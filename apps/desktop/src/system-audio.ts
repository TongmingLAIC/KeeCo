import type { Session, WebContents } from 'electron';
import { sameOrigin, type TrustedOriginProvider } from './window-security.js';

export function supportsSystemAudio(platform: string, version: string, packaged: boolean): boolean {
  if (platform === 'win32') return true;
  // Development Electron/its terminal lacks the packaged audio permission
  // declaration and can return a silent track on macOS. Do not advertise it.
  if (platform !== 'darwin' || !packaged) return false;
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 14 || (major === 14 && minor >= 2);
}

/** No arbitrary desktop/window picker or renderer-supplied source identifiers. */
export function installSystemAudio(
  session: Session,
  getContents: () => WebContents | undefined,
  origin: TrustedOriginProvider,
  supported: () => boolean,
  authorize: () => Promise<boolean>
): (contents: WebContents | null) => boolean {
  const trusted = (contents: WebContents | null) =>
    !!contents &&
    contents === getContents() &&
    !contents.isDestroyed() &&
    supported() &&
    sameOrigin(contents.getURL(), origin());
  session.setDisplayMediaRequestHandler(async (request, callback) => {
    const contents = getContents();
    const frame = request.frame;
    if (
      !contents ||
      !frame ||
      !request.userGesture ||
      !request.audioRequested ||
      !request.videoRequested
    ) {
      callback({});
      return;
    }
    const current = () =>
      trusted(contents) &&
      frame === contents.mainFrame &&
      frame.parent === null &&
      sameOrigin(frame.url, origin()) &&
      sameOrigin(request.securityOrigin, origin());
    let granted = false;
    try {
      granted = current() && (await authorize()) && current();
    } catch {
      // The requesting frame can disappear during the backend admission check.
    }
    // getDisplayMedia needs video. Only this application's own frame is granted;
    // the client immediately drops it and mixes the audio with its microphone.
    callback(granted ? { video: frame, audio: 'loopback' } : {});
  });
  return trusted;
}
