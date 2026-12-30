// Public Ed25519 keys trusted to sign CELLO release manifests (Option B: signed manifest on top of npm).
// Private keys live offline / in KMS and are never shipped in the client.
// Rotate by appending a new key entry before retiring the old key.

export interface ReleaseSigningKey {
  readonly id: string;
  readonly publicKey: Uint8Array;
}

const hex = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "hex"));

// Production release signing public keys.
// Key ID "paper-2026-11" is the offline root public key; "release-2026-12" is the dedicated CI release-signing key.
export const PRODUCTION_RELEASE_KEYS: readonly ReleaseSigningKey[] = [
  {
    id: "paper-2026-11",
    publicKey: hex("7d05ff4e73879c4e1b7bb4a84f381c1aa4f7c550d6088004484c773efad3f5cc"),
  },
  {
    id: "release-2026-12",
    publicKey: hex("0dab2a9a1ae8ab8e17b44adb5ee629d74b9ae18cab6ff47cfaca83848db8ba7f"),
  },
];
