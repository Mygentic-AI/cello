#!/usr/bin/env node
// Generates and signs <channel>.json + <channel>.json.sig for CELLO releases (Option B: signed manifest on top of npm).
// Usage:
//   node src/updater/sign-manifest.ts \
//     --channel latest \
//     --cli-version 0.0.350 \
//     [--mcp-http-version 0.2.5] \
//     [--recommended 0.0.349] \
//     [--min 0.0.0] \
//     --key-hex-env CELLO_RELEASE_KEY_HEX \
//     --out-dir ./release-manifest
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  type PackageReleaseEntry,
  type UpdateChannel,
  signReleaseManifest,
  verifyReleaseManifest,
} from "./release-manifest.ts";

function flag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function fetchNpmIntegrity(pkg: string, version: string): Promise<string> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const body = (await res.json()) as { dist?: { integrity?: string } };
  if (!body.dist?.integrity) throw new Error(`npm registry returned no dist.integrity for ${pkg}@${version}`);
  return body.dist.integrity;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const channel = (flag(args, "--channel") ?? "latest") as UpdateChannel;
  if (channel !== "latest" && channel !== "beta") throw new Error("--channel must be latest or beta");
  const cliVersion = flag(args, "--cli-version");
  if (!cliVersion) throw new Error("--cli-version is required");
  const mcpHttpVersion = flag(args, "--mcp-http-version");
  const recommendedVersion = flag(args, "--recommended") ?? cliVersion;
  const minVersion = flag(args, "--min") ?? "0.0.0";
  const keyEnvName = flag(args, "--key-hex-env") ?? "CELLO_RELEASE_KEY_HEX";
  const outDir = flag(args, "--out-dir") ?? ".";

  const keyHex = process.env[keyEnvName]?.trim();
  delete process.env[keyEnvName];
  if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new Error(`Environment variable ${keyEnvName} must contain a 64-character hex Ed25519 private key seed.`);
  }
  const buf = Buffer.from(keyHex, "hex");
  const seed = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  try {
    const publicKey = ed25519.getPublicKey(seed);
    const packages: Record<string, PackageReleaseEntry> = {
      "@cello-protocol/cli": {
        version: cliVersion,
        integrity: await fetchNpmIntegrity("@cello-protocol/cli", cliVersion),
        recommendedVersion,
        minVersion,
      },
    };
    if (mcpHttpVersion) {
      packages["@cello-protocol/mcp-http"] = {
        version: mcpHttpVersion,
        integrity: await fetchNpmIntegrity("@cello-protocol/mcp-http", mcpHttpVersion),
        recommendedVersion: mcpHttpVersion,
        minVersion: "0.0.0",
      };
    }

    const rawJson = `${JSON.stringify({
      schema: 1,
      channel,
      issuedAt: new Date().toISOString(),
      packages,
    }, null, 2)}\n`;

    const signatureHex = signReleaseManifest(rawJson, seed);
    verifyReleaseManifest(rawJson, signatureHex, {
      expectedChannel: channel,
      keys: [{ id: "self-check", publicKey }],
    });

    mkdirSync(outDir, { recursive: true });
    const manifestPath = join(outDir, `${channel}.json`);
    const sigPath = join(outDir, `${channel}.json.sig`);
    writeFileSync(manifestPath, rawJson, "utf8");
    writeFileSync(sigPath, `${signatureHex}\n`, "utf8");
    process.stdout.write(`Signed ${manifestPath} and ${sigPath} (pubkey: ${Buffer.from(publicKey).toString("hex")}).\n`);
  } finally {
    buf.fill(0);
  }
}

await main();
