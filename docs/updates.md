# Updates and auto-start

CELLO checks for new releases in the background and applies them automatically, without logging you out or interrupting connected MCP clients.

## How auto-updates work

Every 30 minutes, the daemon checks the signed release manifest for its channel (`latest` by default) at `https://releases.celloprotocol.com`:

1. It verifies the manifest's Ed25519 signature against the release keys built into CELLO and rejects any manifest older than the last trusted one for that channel.
2. When a newer version is listed, it downloads the package tarball from npm and verifies that the SHA-512 hash of the downloaded bytes matches the hash in the signed manifest before installing.
3. If `@cello-protocol/mcp-http` is also installed globally on the same machine, the same check updates it when a newer signed version is available.
4. Once installed, if the daemon is managed by your OS service manager, it drains in-flight calls, tells connected MCP clients a restart is planned, and exits so the service manager starts the new version right away. Local MCP clients reconnect silently without ringing a disconnect alert.

If an upgraded version crashes during startup before reaching healthy uptime, CELLO blocklists that version automatically so it will not crash-loop into it on later checks.

## Keeping the daemon running across reboots

Enable the per-user OS service so the daemon starts on login and restarts automatically after updates:

```
cello daemon enable
```

- **macOS:** installs a per-user LaunchAgent (`io.cello.daemon`).
- **Linux:** installs a `systemd --user` service (`cello-daemon.service`).

Check or remove it at any time:

```
cello daemon status
cello daemon disable
```

If an unmanaged daemon is already running when you run `cello daemon enable`, CELLO stops it cleanly before handing over to the service manager. `cello login` and `cello logout` coordinate with the service when it is installed.

## Updating manually or switching channels

Run a check immediately:

```
cello update
```

To test prereleases on the `beta` channel:

```
cello update --channel beta
```

To keep background checks on `beta`, set `CELLO_UPDATE_CHANNEL=beta` in the daemon's environment.

## Turning auto-updates off

Background self-updates are automatically skipped when:

- `CELLO_DISABLE_AUTOUPDATE=1` is set
- `CELLO_HOSTED=1` is set (hosted containers roll immutable images instead)
- CELLO is running from a local git checkout

Manual `cello update` still works if you run it explicitly.

## Troubleshooting

**`cello status` says the global npm directory is not writable without `sudo`.**
Background updates never prompt for `sudo`. Point npm at a folder you own and reinstall CELLO there:

```
npm config set prefix ~/.local
export PATH="$HOME/.local/bin:$PATH"
npm i -g --prefer-online @cello-protocol/cli@latest
```

**An update was installed, but the daemon did not restart.**
If `cello daemon enable` is not set up, background updates install the package and leave your running daemon alone so they never stop it permanently. Run `cello logout && cello login` to switch to the new version, or run `cello daemon enable` so future updates restart automatically.
