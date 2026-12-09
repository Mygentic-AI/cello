// Inline JSON support for verify-seal & verify-transcript, plus hosted-friendly inline export-transcript.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ZERO_HASH, toHex } from "../src/protocol/encode.ts";
import { type Signer, generateIdentitySeeds, signerFromSeeds } from "../src/protocol/identity.ts";
import { RunningMerkle, consistencyPath } from "../src/protocol/merkle.ts";
import { saltedContentHash } from "../src/protocol/salt.ts";
import { type SealRecordOnWire, SEAL_RECORD_FORMAT, encodeHashes, sealId } from "../src/protocol/seal.ts";
import { type Body, EntryKind, EntryMode, type EntryFields, type SealCertificateFields, ackBytes, bodyBytes, ciphertextHash, deliveryAckBytes, entryBytes, entryHash, refusedList, sealCertificateBytes, sealKeyBindingBytes, sealLogHeadBytes, sealRequestBytes, structureHash } from "../src/protocol/structures.ts";
import { type HeldEntry, buildTranscript } from "../src/protocol/transcript.ts";
import { identityCodec, signatureCodec, signedAck, signedDeliveryAck, signedEntry, signedSealCertificate, signedSealLogHead, signedSealRequest } from "../src/protocol/wire.ts";
import { DaemonRefused } from "../src/ipc/client.ts";
import { exportTranscript, runLocal } from "../src/local-operations.ts";
import { sessionOpening } from "./edit-signed.ts";

async function makeSignedFixtures(): Promise<{
  sealKeyHex: string;
  sealRecord: SealRecordOnWire;
  transcriptFile: unknown;
  transcriptSummary: Record<string, unknown>;
}> {
  const [sealKey, server, alice, bob] = await Promise.all([1, 2, 3, 4].map(() => signerFromSeeds(generateIdentitySeeds()))) as [Signer, Signer, Signer, Signer];
  const sessionId = new Uint8Array(16).fill(9);
  const salt = new Uint8Array(randomBytes(32));
  const tree = new RunningMerkle();
  const roots = [tree.root()];
  const heads = new Map<Signer, { seq: number; hash: Uint8Array }>();
  const held: HeldEntry[] = [];
  const hashes: Uint8Array[] = [];

  const lines: { author: Signer; text: string }[] = [
    { author: alice, text: "Hello Bob" },
    { author: bob, text: "Hello Alice" },
  ];
  for (const line of lines) {
    const body = bodyBytes({ n: new Uint8Array(randomBytes(16)), text: line.text, signal: "over" as Body["signal"], est_minutes: null });
    const head = heads.get(line.author);
    const position = held.length + 1;
    const fields: EntryFields = {
      serverId: server.id,
      sessionId,
      authorId: line.author.id,
      authorSeq: (head?.seq ?? 0) + 1,
      prevOwnHash: head?.hash ?? ZERO_HASH,
      readPosition: position - 1,
      readRoot: roots[position - 1] as Uint8Array,
      kind: EntryKind.message,
      mode: EntryMode.reply,
      contentHash: saltedContentHash(salt, body),
      ciphertextHash: ciphertextHash(body),
      notAfter: 2_000_000_000_000,
    };
    const hash = entryHash(fields);
    const root = tree.append(hash);
    roots.push(root);
    heads.set(line.author, { seq: fields.authorSeq, hash });
    hashes.push(hash);
    const ack = { serverId: server.id, sessionId, position, entryHash: hash, root, time: 1_000 + position };
    held.push({
      position,
      entry: signedEntry.encode({ fields, signature: await line.author.sign("cello-entry", entryBytes(fields)) }),
      ack: signedAck.encode({ fields: ack, signature: await server.sign("cello-ack", ackBytes(ack)) }),
      body,
    });
  }

  const n = hashes.length;
  const root = roots[n] as Uint8Array;
  const request = { serverId: server.id, sessionId, sealerId: alice.id, counterpartyId: bob.id, throughPosition: n, root };
  const requestBytes = sealRequestBytes(request);
  const dack = { serverId: server.id, sessionId, readerId: bob.id, throughPosition: n, entryHash: hashes[n - 1] as Uint8Array, root, screenedThrough: n, refused: refusedList([]) };
  const certFields: SealCertificateFields = {
    sealKeyId: sealKey.id,
    serverId: server.id,
    sessionId,
    sealerId: alice.id,
    counterpartyId: bob.id,
    requestHash: structureHash(requestBytes),
    root,
    throughPosition: n,
    tip: n,
    closed: 0,
    receivedThrough: n,
    deliveryAckHash: structureHash(deliveryAckBytes(dack)),
    time: 5_000,
  };
  const log = new RunningMerkle();
  const path = log.nextLeafPath();
  const head = { sealKeyId: sealKey.id, size: 1, root: log.append(sealId(sealCertificateBytes(certFields))), time: 5_000 };
  const sealRecord: SealRecordOnWire = {
    format: SEAL_RECORD_FORMAT,
    certificate: signedSealCertificate.encode({ fields: certFields, signature: await sealKey.sign("cello-seal-certificate", sealCertificateBytes(certFields)) }),
    request: signedSealRequest.encode({ fields: request, signature: await alice.sign("cello-seal-request", requestBytes) }),
    ...(await sessionOpening(server, sessionId, alice, bob)),
    deliveryAck: signedDeliveryAck.encode({ fields: dack, signature: await bob.sign("cello-delivery-ack", deliveryAckBytes(dack)) }),
    deliveryProof: encodeHashes(consistencyPath(hashes, n)),
    sealer: identityCodec.encode(alice.publicIdentity),
    counterparty: identityCodec.encode(bob.publicIdentity),
    sealKey: identityCodec.encode(sealKey.publicIdentity),
    server: identityCodec.encode(server.publicIdentity),
    sealKeyBinding: signatureCodec.encode(await server.sign("cello-seal-key-binding", sealKeyBindingBytes({ serverId: server.id, sealKeyId: sealKey.id }))),
    log: { index: 0, head: signedSealLogHead.encode({ fields: head, signature: await sealKey.sign("cello-seal-log-head", sealLogHeadBytes(head)) }), path: encodeHashes(path) },
  };

  const built = await buildTranscript({
    session: toHex(sessionId),
    sealCommand: "cello seal s --agent Alice",
    entries: held,
    seals: [sealRecord],
    salt,
    reveal: undefined,
    all: true,
    sealId: undefined,
  });
  assert.ok(built.ok);
  return {
    sealKeyHex: toHex(sealKey.id),
    sealRecord,
    transcriptFile: built.file,
    transcriptSummary: built.summary as unknown as Record<string, unknown>,
  };
}

test("verify-seal accepts inline json or file, rejects neither/both/malformed/tampered", async () => {
  const { sealKeyHex, sealRecord } = await makeSignedFixtures();
  const dir = mkdtempSync(join(tmpdir(), "cello-verify-seal-"));
  const filePath = join(dir, "seal.json");
  const jsonText = JSON.stringify(sealRecord);
  writeFileSync(filePath, jsonText);

  const byFile = await runLocal("verify_seal", { file: filePath, seal_key: sealKeyHex });
  const byJson = await runLocal("verify_seal", { json: jsonText, seal_key: sealKeyHex });
  assert.equal(byFile["ok"], true);
  assert.deepEqual(byJson, byFile);

  // Tampered inline JSON fails cryptographic check
  const tampered = structuredClone(sealRecord) as unknown as Record<string, unknown>;
  (tampered["log"] as { index: number }).index = 999;
  const tamperedRes = await runLocal("verify_seal", { json: JSON.stringify(tampered), seal_key: sealKeyHex });
  assert.equal(tamperedRes["ok"], false);

  // Wrong seal key
  const wrongKey = await runLocal("verify_seal", { json: jsonText, seal_key: "00".repeat(32) });
  assert.equal(wrongKey["ok"], false);
  assert.equal(wrongKey["fault"], "wrong_seal_key");

  // Malformed JSON
  const malformed = await runLocal("verify_seal", { json: "{not json", seal_key: sealKeyHex });
  assert.equal(malformed["ok"], false);
  assert.equal(malformed["fault"], "unreadable_json");

  // Neither file nor json
  const neither = await runLocal("verify_seal", { seal_key: sealKeyHex });
  assert.equal(neither["ok"], false);
  assert.equal(neither["fault"], "bad_argument");

  // Both file and json
  const both = await runLocal("verify_seal", { file: filePath, json: jsonText, seal_key: sealKeyHex });
  assert.equal(both["ok"], false);
  assert.equal(both["fault"], "bad_argument");
});

test("verify-transcript accepts inline json or file, rejects neither/both/malformed/tampered", async () => {
  const { sealKeyHex, transcriptFile } = await makeSignedFixtures();
  const dir = mkdtempSync(join(tmpdir(), "cello-verify-tx-"));
  const filePath = join(dir, "transcript.json");
  const jsonText = JSON.stringify(transcriptFile);
  writeFileSync(filePath, jsonText);

  const byFile = await runLocal("verify_transcript", { file: filePath, seal_key: sealKeyHex });
  const byJson = await runLocal("verify_transcript", { json: jsonText, seal_key: sealKeyHex });
  assert.equal(byFile["ok"], true);
  assert.deepEqual(byJson, byFile);

  // Tampered revealed message fails cryptographic check
  const tampered = structuredClone(transcriptFile) as { revealed: { position: number; body: string }[] };
  tampered.revealed[0]!.body = Buffer.from(bodyBytes({ n: new Uint8Array(16), text: "Forged text", signal: "over", est_minutes: null })).toString("base64url");
  const tamperedRes = await runLocal("verify_transcript", { json: JSON.stringify(tampered), seal_key: sealKeyHex });
  assert.equal(tamperedRes["ok"], false);

  // Malformed, neither, both
  assert.equal((await runLocal("verify_transcript", { json: "bad", seal_key: sealKeyHex }))["fault"], "unreadable_json");
  assert.equal((await runLocal("verify_transcript", { seal_key: sealKeyHex }))["fault"], "bad_argument");
  assert.equal((await runLocal("verify_transcript", { file: filePath, json: jsonText, seal_key: sealKeyHex }))["fault"], "bad_argument");
});

test("exportTranscript supports file out, inline: true, and hosted default inline; round-trips with inline verify-transcript", async () => {
  const { sealKeyHex, transcriptFile, transcriptSummary } = await makeSignedFixtures();
  const dir = mkdtempSync(join(tmpdir(), "cello-export-tx-"));
  const outPath = join(dir, "exported.json");
  const call = async (): Promise<unknown> => ({ file: transcriptFile, summary: transcriptSummary });

  const prevHosted = process.env["CELLO_HOSTED"];
  delete process.env["CELLO_HOSTED"];
  try {
    // 1. Local file export unchanged
    const written = await exportTranscript({ session_id: "s", all: true, out: outPath }, call) as Record<string, unknown>;
    assert.equal(written["file"], outPath);
    assert.equal(written["transcript"], undefined);
    assert.equal(existsSync(outPath), true);
    const diskVerify = await runLocal("verify_transcript", { file: outPath, seal_key: sealKeyHex });
    assert.equal(diskVerify["ok"], true);
    assert.equal(JSON.parse(readFileSync(outPath, "utf8")).format, (transcriptFile as { format: string }).format);

    // Existing file is still never overwritten
    await assert.rejects(
      exportTranscript({ session_id: "s", all: true, out: outPath }, call),
      (e: unknown) => e instanceof DaemonRefused && e.code === "out_exists",
    );

    // 2. Explicit inline: true returns verifiable transcript JSON without writing to disk
    const inlineRes = await exportTranscript({ session_id: "s", all: true, inline: true }, call) as { inline: boolean; transcript: unknown };
    assert.equal(inlineRes.inline, true);
    assert.ok(inlineRes.transcript);
    const verifiedInline = await runLocal("verify_transcript", { json: JSON.stringify(inlineRes.transcript), seal_key: sealKeyHex });
    assert.equal(verifiedInline["ok"], true);

    // 3. Both out and inline: true rejected
    await assert.rejects(
      exportTranscript({ session_id: "s", all: true, out: join(dir, "both.json"), inline: true }, call),
      (e: unknown) => e instanceof DaemonRefused && e.code === "bad_argument",
    );

    // 4. Local without out and without inline rejected
    await assert.rejects(
      exportTranscript({ session_id: "s", all: true }, call),
      (e: unknown) => e instanceof DaemonRefused && e.code === "bad_out_path",
    );

    // 5. CELLO_HOSTED=1 with out omitted automatically returns inline without writing to disk
    process.env["CELLO_HOSTED"] = "1";
    const hostedRes = await exportTranscript({ session_id: "s", all: true }, call) as { inline: boolean; transcript: unknown };
    assert.equal(hostedRes.inline, true);
    assert.deepEqual(hostedRes.transcript, transcriptFile);
    const verifiedHosted = await runLocal("verify_transcript", { json: JSON.stringify(hostedRes.transcript), seal_key: sealKeyHex });
    assert.equal(verifiedHosted["ok"], true);
  } finally {
    if (prevHosted === undefined) delete process.env["CELLO_HOSTED"];
    else process.env["CELLO_HOSTED"] = prevHosted;
  }
});

test("CLI verify-seal and verify-transcript accept --json flag and reject neither/both with exit code 1", async () => {
  const { sealKeyHex, sealRecord, transcriptFile } = await makeSignedFixtures();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

  const sealOk = spawnSync(process.execPath, [cli, "verify-seal", "--json", JSON.stringify(sealRecord), "--seal-key", sealKeyHex], { encoding: "utf8" });
  assert.equal(sealOk.status, 0, sealOk.stderr);
  assert.equal((JSON.parse(sealOk.stdout) as { ok: boolean }).ok, true);

  const txOk = spawnSync(process.execPath, [cli, "verify-transcript", "--json", JSON.stringify(transcriptFile), "--seal-key", sealKeyHex], { encoding: "utf8" });
  assert.equal(txOk.status, 0, txOk.stderr);
  assert.equal((JSON.parse(txOk.stdout) as { ok: boolean }).ok, true);

  const missing = spawnSync(process.execPath, [cli, "verify-seal", "--seal-key", sealKeyHex], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.equal((JSON.parse(missing.stdout) as { fault: string }).fault, "bad_argument");
});
