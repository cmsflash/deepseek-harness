import { argon2, randomBytes, timingSafeEqual } from "node:crypto";

export interface Argon2Params { memory: number; passes: number; parallelism: number; tagLength: number }
export const DEFAULT_ARGON2: Argon2Params = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };

function derive(password: string, salt: Buffer, p: Argon2Params): Promise<Buffer> {
  return new Promise((res, rej) =>
    argon2("argon2id", { message: password, nonce: salt, ...p }, (err, key) => (err ? rej(err) : res(Buffer.from(key)))),
  );
}

/** Returns a PHC-style string: $argon2id$v=19$m=..,t=..,p=..$salt$hash */
export async function hashPassword(password: string, p: Argon2Params = DEFAULT_ARGON2): Promise<string> {
  const salt = randomBytes(16);
  const hash = await derive(password, salt, p);
  return `$argon2id$v=19$m=${p.memory},t=${p.passes},p=${p.parallelism}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([\w-]+)\$([\w-]+)$/.exec(encoded);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, "base64url");
  const got = await derive(password, Buffer.from(m[4]!, "base64url"), {
    memory: Number(m[1]), passes: Number(m[2]), parallelism: Number(m[3]), tagLength: expected.length,
  });
  return got.length === expected.length && timingSafeEqual(got, expected);
}
