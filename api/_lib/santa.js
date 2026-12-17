// Secret Santa — live draw stored in Redis (Upstash).
// Every state change runs as one Lua script, so Redis executes it atomically:
// two people spinning at the same moment can never get the same recipient.

import crypto from 'node:crypto';

const K = {
  people: 'santa:people',   // LIST  of participant names (order = admin's list)
  assign: 'santa:assign',   // HASH  giver -> receiver
  devGiver: 'santa:dev',    // HASH  giver -> device id that spun for them
  devUsed: 'santa:devused', // HASH  device id -> giver (one spin per phone)
  time: 'santa:time',       // HASH  giver -> ISO time of the spin
};
const ALL_KEYS = [K.people, K.assign, K.devGiver, K.devUsed, K.time];

let client = null;

export async function redis() {
  if (globalThis.__santaRedis) return globalThis.__santaRedis; // used by local tests
  if (client) return client;
  const url = process.env.REDIS_KV_REST_API_URL || process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.REDIS_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Redis is not configured');
  const { Redis } = await import('@upstash/redis');
  const r = new Redis({ url, token, automaticDeserialization: false });
  client = { eval: (script, keys, args) => r.eval(script, keys, args.map(String)) };
  return client;
}

export function cleanName(s) {
  return String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim().slice(0, 60);
}

// ---------------------------------------------------------------- scripts

// Public state: names in list order, and which of them have already spun.
const STATE = `
local people = redis.call('LRANGE', KEYS[1], 0, -1)
local spun = redis.call('HKEYS', KEYS[2])
local out = {#people}
for _, p in ipairs(people) do table.insert(out, p) end
for _, s in ipairs(spun) do table.insert(out, s) end
return out
`;

// The draw. ARGV: giver, device, random number in [0,1), ISO time.
// Rules: never yourself, never someone already taken, and never a dead end.
// A dead end can only happen when one giver is left and the only name left is
// their own. So when exactly two people have not spun (me and X) and nobody has
// drawn X yet, I must draw X. With 2+ people left, a valid finish always exists.
const SPIN = `
local people = redis.call('LRANGE', KEYS[1], 0, -1)
if #people < 2 then return {'ERR', 'CLOSED'} end
local giver, device = ARGV[1], ARGV[2]
local known = false
for _, p in ipairs(people) do if p == giver then known = true end end
if not known then return {'ERR', 'UNKNOWN'} end

local existing = redis.call('HGET', KEYS[2], giver)
if existing then
  if redis.call('HGET', KEYS[3], giver) == device then return {'OK', existing, 'again'} end
  return {'ERR', 'ALREADY'}
end
local usedFor = redis.call('HGET', KEYS[4], device)
if usedFor and usedFor ~= giver then return {'ERR', 'DEVICE', usedFor} end

local flat = redis.call('HGETALL', KEYS[2])
local spun, taken = {}, {}
for i = 1, #flat, 2 do spun[flat[i]] = true; taken[flat[i + 1]] = true end

local others = {}
for _, p in ipairs(people) do if p ~= giver and not spun[p] then table.insert(others, p) end end

local cand = {}
if #others == 1 and not taken[others[1]] then
  cand = { others[1] }
else
  for _, p in ipairs(people) do if p ~= giver and not taken[p] then table.insert(cand, p) end end
end
if #cand == 0 then return {'ERR', 'NOCAND'} end

local idx = math.floor(tonumber(ARGV[3]) * #cand) + 1
if idx > #cand then idx = #cand end
if idx < 1 then idx = 1 end
local pick = cand[idx]
redis.call('HSET', KEYS[2], giver, pick)
redis.call('HSET', KEYS[3], giver, device)
redis.call('HSET', KEYS[4], device, giver)
redis.call('HSET', KEYS[5], giver, ARGV[4])
return {'OK', pick, 'new'}
`;

// Admin status: names, then flat triples giver/receiver/time.
const STATUS = `
local people = redis.call('LRANGE', KEYS[1], 0, -1)
local out = {#people}
for _, p in ipairs(people) do table.insert(out, p) end
for _, p in ipairs(people) do
  local r = redis.call('HGET', KEYS[2], p)
  if r then
    table.insert(out, p); table.insert(out, r)
    table.insert(out, redis.call('HGET', KEYS[5], p) or '')
  end
end
return out
`;

// Replace the list. Refused once anyone has spun, unless ARGV[1] == 'force'
// (which also wipes every spin).
const SET_PEOPLE = `
if ARGV[1] ~= 'force' and redis.call('HLEN', KEYS[2]) > 0 then return {'ERR', 'STARTED'} end
redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5])
for i = 2, #ARGV do redis.call('RPUSH', KEYS[1], ARGV[i]) end
return {'OK', tostring(#ARGV - 1)}
`;

// Undo one person's spin: frees their recipient and their phone.
const RESET_ONE = `
local giver = ARGV[1]
if not redis.call('HGET', KEYS[2], giver) then return {'ERR', 'NOTSPUN'} end
local dev = redis.call('HGET', KEYS[3], giver)
redis.call('HDEL', KEYS[2], giver)
redis.call('HDEL', KEYS[3], giver)
redis.call('HDEL', KEYS[5], giver)
if dev then redis.call('HDEL', KEYS[4], dev) end
return {'OK', giver}
`;

// Remove a participant mid-draw. ARGV: name, random, random, ISO time.
// 1. Take them off the list. If they had spun, their recipient goes back into the pool.
// 2. Whoever had drawn them is redrawn right away (same rules, same phone binding).
// 3. If that ever leaves a dead end (the last person left could only draw themselves),
//    one existing pair A->B becomes A->x so that x can still draw B.
// Returns {'OK', changed givers...}: people whose recipient changed and must be told.
const REMOVE_PERSON = `
local name = ARGV[1]
local people = redis.call('LRANGE', KEYS[1], 0, -1)
local known = false
for _, p in ipairs(people) do if p == name then known = true end end
if not known then return {'ERR', 'NOTFOUND'} end
redis.call('LREM', KEYS[1], 0, name)

if redis.call('HGET', KEYS[2], name) then
  local dev = redis.call('HGET', KEYS[3], name)
  redis.call('HDEL', KEYS[2], name)
  redis.call('HDEL', KEYS[3], name)
  redis.call('HDEL', KEYS[5], name)
  if dev then redis.call('HDEL', KEYS[4], dev) end
end

people = redis.call('LRANGE', KEYS[1], 0, -1)
local changed = {}
local rnds = { tonumber(ARGV[2]), tonumber(ARGV[3]) }

local function snapshot()
  local flat = redis.call('HGETALL', KEYS[2])
  local spun, taken, pairs_ = {}, {}, {}
  for i = 1, #flat, 2 do
    spun[flat[i]] = true; taken[flat[i + 1]] = true
    table.insert(pairs_, { flat[i], flat[i + 1] })
  end
  return spun, taken, pairs_
end
local function pickIdx(n, r) local i = math.floor(r * n) + 1; if i > n then i = n end; if i < 1 then i = 1 end; return i end
-- make x the recipient of a random existing giver (never x itself, never someone who gives to x)
local function spliceIn(x, r)
  local _, _, pairs_ = snapshot()
  local opts = {}
  for _, pr in ipairs(pairs_) do if pr[1] ~= x and pr[2] ~= x then table.insert(opts, pr) end end
  if #opts == 0 then return nil end
  local pr = opts[pickIdx(#opts, r)]
  redis.call('HSET', KEYS[2], pr[1], x)
  redis.call('HSET', KEYS[5], pr[1], ARGV[4])
  table.insert(changed, pr[1])
  return pr[2]
end

-- whoever drew the removed person
local drew = nil
do
  local _, _, pairs_ = snapshot()
  for _, pr in ipairs(pairs_) do if pr[2] == name then drew = pr[1] end end
end
if drew then
  redis.call('HDEL', KEYS[2], drew)
  local spun, taken = snapshot()
  local others = {}
  for _, p in ipairs(people) do if p ~= drew and not spun[p] then table.insert(others, p) end end
  local cand = {}
  if #others == 1 and not taken[others[1]] then
    cand = { others[1] }
  else
    for _, p in ipairs(people) do if p ~= drew and not taken[p] then table.insert(cand, p) end end
  end
  if #cand > 0 then
    redis.call('HSET', KEYS[2], drew, cand[pickIdx(#cand, rnds[1])])
  else
    -- only "drew" is left untaken: someone else gives to "drew", "drew" takes their old recipient
    local freed = spliceIn(drew, rnds[1])
    if freed then redis.call('HSET', KEYS[2], drew, freed) end
  end
  redis.call('HSET', KEYS[5], drew, ARGV[4])
  table.insert(changed, drew)
end

-- final dead-end check
local spun, taken = snapshot()
local U, R = {}, {}
for _, p in ipairs(people) do
  if not spun[p] then table.insert(U, p) end
  if not taken[p] then table.insert(R, p) end
end
if #U == 1 and #R == 1 and U[1] == R[1] then spliceIn(U[1], rnds[2]) end

local out = {'OK'}
for _, c in ipairs(changed) do table.insert(out, c) end
return out
`;

const RESET_ALL = `
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4], KEYS[5])
return {'OK'}
`;

// ---------------------------------------------------------------- operations

export async function getState() {
  const r = await (await redis()).eval(STATE, ALL_KEYS, []);
  const n = Number(r[0]);
  const people = r.slice(1, 1 + n);
  const spun = new Set(r.slice(1 + n));
  return { open: people.length >= 2, people: people.map((name) => ({ name, spun: spun.has(name) })) };
}

export async function spin(giver, device) {
  const rnd = crypto.randomInt(0, 1_000_000_000) / 1_000_000_000;
  const r = await (await redis()).eval(SPIN, ALL_KEYS, [giver, device, rnd, new Date().toISOString()]);
  if (r[0] === 'OK') return { ok: true, receiver: r[1], again: r[2] === 'again' };
  return { ok: false, error: r[1], usedFor: r[2] };
}

export async function getStatus() {
  const r = await (await redis()).eval(STATUS, ALL_KEYS, []);
  const n = Number(r[0]);
  const people = r.slice(1, 1 + n);
  const pairs = [];
  for (let i = 1 + n; i < r.length; i += 3) pairs.push({ giver: r[i], receiver: r[i + 1], time: r[i + 2] });
  return { people, pairs };
}

export async function setPeople(names, force) {
  const r = await (await redis()).eval(SET_PEOPLE, ALL_KEYS, [force ? 'force' : 'normal', ...names]);
  return r[0] === 'OK' ? { ok: true, count: Number(r[1]) } : { ok: false, error: r[1] };
}

export async function resetOne(giver) {
  const r = await (await redis()).eval(RESET_ONE, ALL_KEYS, [giver]);
  return r[0] === 'OK' ? { ok: true } : { ok: false, error: r[1] };
}

export async function removePerson(name) {
  const r1 = crypto.randomInt(0, 1_000_000_000) / 1_000_000_000;
  const r2 = crypto.randomInt(0, 1_000_000_000) / 1_000_000_000;
  const r = await (await redis()).eval(REMOVE_PERSON, ALL_KEYS, [name, r1, r2, new Date().toISOString()]);
  if (r[0] !== 'OK') return { ok: false, error: r[1] };
  return { ok: true, changed: [...new Set(r.slice(1))] };
}

export async function resetAll() {
  await (await redis()).eval(RESET_ALL, ALL_KEYS, []);
  return { ok: true };
}

// ---------------------------------------------------------------- admin auth

// Password comes from the SANTA_ADMIN_PASSWORD environment variable.
// Failed attempts are counted per IP; more than 10 in 15 minutes locks that IP out.
const FAIL = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], 900) end
return n
`;
const FAILS = `return redis.call('GET', KEYS[1]) or '0'`;

export async function checkAdmin(password, ip) {
  const expected = process.env.SANTA_ADMIN_PASSWORD;
  if (!expected) return { ok: false, status: 503, error: 'NO_ADMIN_PASSWORD' };
  const key = 'santa:adminfail:' + (ip || 'unknown');
  const c = await redis();
  if (Number(await c.eval(FAILS, [key], [])) >= 10) return { ok: false, status: 429, error: 'LOCKED' };
  const a = crypto.createHash('sha256').update(String(password || '')).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  if (crypto.timingSafeEqual(a, b)) return { ok: true };
  await c.eval(FAIL, [key], []);
  return { ok: false, status: 401, error: 'BAD_PASSWORD' };
}
