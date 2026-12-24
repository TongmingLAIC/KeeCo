import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import {
  computerIntegration,
  type ComputerDriver,
  type ComputerDriverOptions,
  type ComputerIntegration
} from '@keeco/plugins/composition/libraries/computer-integration';
import { ComputerUseService } from '@keeco/computer-use';
import {
  InMemoryInteractionStore,
  InteractionAuthority,
  type OwnedAttachmentPort
} from '@keeco/interaction-runtime';
import {
  createAuthoringInteractionExecution,
  type AuthoringExecutionPort
} from '@keeco/execution-plane';

const exec = promisify(execFile);
export type AuthoringComputerDriver = ReturnType<ComputerIntegration['installedDriver']>;

// Fixed host-owned source. Candidate content is a UTF-8 resource, never Swift
// source or a command. This application has no access to business stores.
const fixtureSource = `import AppKit
final class Fixture: NSObject, NSApplicationDelegate {
  var window: NSWindow!
  func applicationDidFinishLaunching(_ notification: Notification) {
    window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 640, height: 480), styleMask: [.titled, .closable], backing: .buffered, defer: false)
    window.title = "KeeCo 创建与优化测试"
    window.isReleasedWhenClosed = false
    let scroll = NSScrollView(frame: window.contentView!.bounds)
    scroll.hasVerticalScroller = true
    let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 620, height: 480))
    text.isVerticallyResizable = true
    text.isHorizontallyResizable = false
    text.autoresizingMask = [.width]
    text.textContainer!.widthTracksTextView = true
    text.isRichText = false
    text.font = NSFont.systemFont(ofSize: 18)
    text.string = (try? String(contentsOf: Bundle.main.url(forResource: "input", withExtension: "txt")!, encoding: .utf8)) ?? ""
    scroll.documentView = text
    window.contentView!.addSubview(scroll)
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(text)
    NSApp.activate(ignoringOtherApps: true)
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
`;

// One owned test window at a time per local backend; native providers share
// the foreground desktop even though AX calls are bound to a PID and token.
let active = false;
export function createLocalAuthoringComputer(options: {
  authorize: AuthoringExecutionPort['validate'];
  subjectId(actor: Parameters<AuthoringExecutionPort['validate']>[0]): Promise<string>;
  driver?: AuthoringComputerDriver;
}): AuthoringExecutionPort {
  const integration = computerIntegration;
  if (!integration) throw Error('computer_provider_unavailable');
  const driver = options.driver ?? integration.installedDriver();
  const attachments: OwnedAttachmentPort = {
    async write() {
      throw new Error('authoring_computer_images_unavailable');
    },
    async open() {
      return { refused: 'not-found' };
    }
  };
  const provider = (launchOwnedApplication?: ComputerDriverOptions['launchOwnedApplication']) =>
    integration.driver({
      client: integration.fixtureClient({
        binaryPath: driver.driverBinary,
        socketPath: driver.driverSocket,
        timeoutMs: 15_000
      }),
      version: driver.driverVersion,
      attachments,
      ...(launchOwnedApplication ? { launchOwnedApplication } : {})
    });
  const ready = async () => {
    if (process.platform !== 'darwin') return false;
    try {
      await access('/usr/bin/swiftc');
      const verified = await integration.verify({
        binaryPath: driver.driverBinary,
        expectedSha256: driver.driverSha256
      });
      if (!verified.ok) return false;
      const probe = provider();
      try {
        return (await probe.describe()).available;
      } finally {
        await probe.dispose();
      }
    } catch {
      return false;
    }
  };
  const port = createAuthoringInteractionExecution({
    family: 'computer',
    ready,
    authorize: options.authorize,
    async open(input) {
      if (!input.policy.computerFixture) throw new Error('authoring_computer_fixture_required');
      if (active) throw new Error('authoring_computer_busy');
      active = true;
      let root: string | undefined;
      let bundle: string | undefined;
      let child: ChildProcess | undefined;
      let native: ComputerDriver | undefined;
      let closed = false;
      const store = new InMemoryInteractionStore();
      let service: ComputerUseService | undefined;
      let subjectId: string | undefined;
      const closeChild = async () => {
        if (child?.pid && child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()));
          child.kill('SIGKILL');
          await exited;
        }
      };
      const close = async () => {
        closed = true;
        try {
          const results = await Promise.allSettled(
            (subjectId ? await store.listResourcesByOwner(subjectId) : [])
              .filter((resource) => resource.status !== 'closed')
              .map(async (resource) => {
                const result = await service?.stop({
                  resourceId: resource.id,
                  reason: 'authoring-test-cleanup'
                });
                if (result && ('error' in result || result.close?.closed === false))
                  throw new Error(`authoring_computer_cleanup_failed:${JSON.stringify(result)}`);
              })
          );
          const failed = results.find((result) => result.status === 'rejected');
          // The child handle belongs only to this fixture. Also close it if
          // provider provisioning failed before recording a resource binding.
          await closeChild();
          await native?.dispose();
          if (root) await rm(root, { recursive: true, force: true });
          if (failed?.status === 'rejected') throw failed.reason;
        } finally {
          active = false;
        }
      };
      try {
        subjectId = await options.subjectId(input.actor);
        root = await mkdtemp(join(tmpdir(), 'keeco-authoring-computer-'));
        bundle = join(root, 'AuthoringFixture.app');
        const appRef = `com.keeco.authoring.${newEntityId()}`;
        await mkdir(join(bundle, 'Contents/MacOS'), { recursive: true });
        await mkdir(join(bundle, 'Contents/Resources'), { recursive: true });
        await writeFile(join(root, 'Fixture.swift'), fixtureSource);
        await writeFile(
          join(bundle, 'Contents/Resources/input.txt'),
          input.policy.computerFixture.text
        );
        await writeFile(
          join(bundle, 'Contents/Info.plist'),
          `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${appRef}</string><key>CFBundleName</key><string>KeeCo Authoring Test</string><key>CFBundleExecutable</key><string>Fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`
        );
        await exec(
          '/usr/bin/swiftc',
          [join(root, 'Fixture.swift'), '-o', join(bundle, 'Contents/MacOS/Fixture')],
          { timeout: 60_000, signal: input.signal }
        );
        const runId = newEntityId(),
          grantRef = newEntityId(),
          policyRevision = newEntityId();
        const source = {
          async resolve() {
            input.signal.throwIfAborted();
            if (closed) throw new Error('authoring_environment_closed');
            await options.authorize(input.actor, input.policy);
            return {
              facts: { subjectId: subjectId!, grantRef, policyRevision, selection: {} },
              epoch: policyRevision
            };
          },
          async currentEpoch() {
            await this.resolve();
            return policyRevision;
          }
        };
        native = provider(async (requested, signal) => {
          signal.throwIfAborted();
          if (requested !== appRef || child) throw new Error('authoring_fixture_launch_refused');
          await options.authorize(input.actor, input.policy);
          child = spawn(join(bundle!, 'Contents/MacOS/Fixture'), [], {
            stdio: 'ignore',
            cwd: root
          });
          await new Promise<void>((resolve, reject) => {
            child!.once('spawn', resolve);
            child!.once('error', reject);
          });
          return { pid: child.pid!, close: closeChild };
        });
        service = new ComputerUseService({
          store,
          provider: native,
          authority: new InteractionAuthority({ source, cacheTtlMs: 0 }),
          node: { nodeId: newEntityId(), authorityDomain: 'authoring-test' },
          capacity: { maxLive: 1 }
        });
        return {
          family: 'computer',
          isolated: true,
          service,
          appRef,
          context: {
            scope: { tenantId: input.actor.tenantId, workspaceId: newEntityId() },
            run: { runId, subjectId, grantRef, policyRevision }
          },
          close
        };
      } catch (error) {
        await close();
        throw error;
      }
    }
  });
  return {
    ...port,
    async validate(actor, policy) {
      if (!policy.computerFixture) throw new Error('authoring_computer_fixture_required');
      await port.validate(actor, policy);
    },
    async catalog(actor) {
      const catalog = await port.catalog(actor);
      return {
        ...catalog,
        limitations: [
          ...catalog.limitations,
          'Computer Use 可在本机运行，须提供 computerFixture.text；仅操作宿主创建的专用文本窗口，使用 AX 观察及 activate/set_text/select/scroll，不操作日常应用、不提供全局按键或截图。需已校验的 KeeComputerUse 服务、系统授权及 Swift 编译器。'
        ]
      };
    }
  };
}
