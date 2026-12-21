import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  LINUX_SERVICE_NAME,
  MACOS_SERVICE_LABEL,
  daemonServiceStatus,
  disableDaemonService,
  enableDaemonService,
  renderLaunchAgentPlist,
  renderSystemdUnit,
  stopDaemonService,
} from "../src/daemon/service.ts";

void describe("daemon service manager", () => {
  void it("renders macOS LaunchAgent plist with XML-escaped paths and KeepAlive", () => {
    const plist = renderLaunchAgentPlist({
      celloHome: "/Users/alice & bob/.cello",
      nodePath: "/opt/homebrew/bin/node",
      daemonScript: "/opt/homebrew/lib/node_modules/@cello-protocol/cli/dist/daemon/main.js",
      pathEnv: "/opt/homebrew/bin:/usr/bin",
    });
    assert.match(plist, new RegExp(`<string>${MACOS_SERVICE_LABEL}</string>`));
    assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
    assert.match(plist, /alice &amp; bob\/\.cello/);
  });

  void it("renders Linux systemd user unit with Restart=always and proper escaping", () => {
    const unit = renderSystemdUnit({
      celloHome: "/home/alice 100%/.cello",
      nodePath: "/usr/bin/node",
      daemonScript: "/usr/lib/$dir/main.js",
      pathEnv: "/usr/local/bin:/usr/bin",
    });
    assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/usr\/lib\/\$\$dir\/main\.js"/);
    assert.match(unit, /Environment="CELLO_HOME=\/home\/alice 100%%\/\.cello"/);
    assert.match(unit, /Environment="PATH=\/usr\/local\/bin:\/usr\/bin"/);
    assert.match(unit, /Restart=always/);
    assert.match(unit, /RestartSec=2/);

    assert.throws(
      () => renderSystemdUnit({ celloHome: "/home/alice\nExecStart=/bin/evil" }),
      /Invalid control character/,
    );
    assert.throws(
      () => renderLaunchAgentPlist({ celloHome: "/home/alice\x00" }),
      /Invalid control character/,
    );
  });

  void it("enables, stops, and disables macOS LaunchAgent cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cello-svc-mac-"));
    try {
      const calls: string[] = [];
      const env = {
        platform: "darwin" as const,
        userHome: tmp,
        celloHome: join(tmp, ".cello"),
        nodePath: "/opt/homebrew/bin/node",
        daemonScript: "/tmp/main.js",
        uid: 501,
        exec: (cmd: string, args: string[]) => {
          calls.push(`${cmd} ${args.join(" ")}`);
        },
      };

      assert.equal(daemonServiceStatus(env).installed, false);
      const enabled = enableDaemonService(env);
      assert.equal(enabled.installed, true);
      assert.ok(enabled.unitPath && existsSync(enabled.unitPath));
      assert.match(readFileSync(enabled.unitPath, "utf8"), /io\.cello\.daemon/);
      assert.ok(calls.some((c) => c.startsWith("launchctl bootstrap gui/501 ")));

      assert.equal(stopDaemonService(env), true);
      assert.ok(calls.includes(`launchctl bootout gui/501/${MACOS_SERVICE_LABEL}`));

      const disabled = disableDaemonService(env);
      assert.equal(disabled.installed, false);
      assert.equal(existsSync(enabled.unitPath), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  void it("enables and disables Linux systemd user service cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cello-svc-linux-"));
    try {
      const calls: string[] = [];
      const env = {
        platform: "linux" as const,
        userHome: tmp,
        celloHome: join(tmp, ".cello"),
        nodePath: "/usr/bin/node",
        daemonScript: "/tmp/main.js",
        exec: (cmd: string, args: string[]) => {
          calls.push(`${cmd} ${args.join(" ")}`);
        },
      };

      const enabled = enableDaemonService(env);
      assert.equal(enabled.installed, true);
      assert.ok(enabled.unitPath && existsSync(enabled.unitPath));
      assert.ok(calls.includes("systemctl --user daemon-reload"));
      assert.ok(calls.includes(`systemctl --user enable --now ${LINUX_SERVICE_NAME}`));

      const disabled = disableDaemonService(env);
      assert.equal(disabled.installed, false);
      assert.ok(calls.includes(`systemctl --user disable --now ${LINUX_SERVICE_NAME}`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
