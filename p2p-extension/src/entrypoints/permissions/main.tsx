import { useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../../styles/globals.css';

/**
 * Chrome cannot show camera/microphone prompts inside a side panel, so this page opens in a
 * small pop-up window and asks once for both. The grant belongs to the extension, so the side
 * panel can use the devices afterwards — as long as the browser keeps it ("Forever" in Brave,
 * "Allow on every visit" in Chrome). It then tells the panel, which turns the device on.
 */
function PermissionPage() {
  const params = new URLSearchParams(location.search);
  const device = params.get('device') === 'mic' ? 'mic' : 'camera';
  const retry = params.get('retry') === '1';
  const [state, setState] = useState<'idle' | 'asking' | 'granted' | 'denied'>('idle');
  const isBrave = Boolean((navigator as Navigator & { brave?: unknown }).brave);

  const ask = async () => {
    setState('asking');
    try {
      // Ask for both at once so there is only ever one prompt.
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }).catch(() =>
        navigator.mediaDevices.getUserMedia(device === 'camera' ? { video: true } : { audio: true }),
      );
      stream.getTracks().forEach((t) => t.stop());
      setState('granted');
      await chrome.runtime.sendMessage({ type: 'WP_MEDIA_PERMISSION', device }).catch(() => {});
      setTimeout(() => window.close(), 1500);
    } catch {
      setState('denied');
    }
  };

  return (
    <main className="min-h-screen bg-ink-900 p-6">
      <h1 className="text-xl font-semibold">Allow camera and microphone</h1>
      <p className="mt-2 text-sm leading-6 text-muted">
        Needed once so your friend can see and hear you. Video and audio go straight to your friend, never to a server.
      </p>

      {retry && (
        <p className="mt-4 rounded-xl bg-rose/10 p-3 text-sm leading-6 text-rose">
          The browser only allowed it temporarily and forgot it when this window closed, which also stops your camera
          during the call. Please allow it again with the option below.
        </p>
      )}

      <div className="mt-5 rounded-xl bg-ink-800 p-4 text-sm leading-6">
        <p className="font-medium text-amber">So you're not asked again</p>
        {isBrave ? (
          <p className="mt-1 text-haze/90">
            In Brave's prompt, open the duration menu (it says <em>Until I close this site</em>), choose{' '}
            <strong>Forever</strong>, then click <strong>Allow</strong>.
          </p>
        ) : (
          <p className="mt-1 text-haze/90">
            Choose <strong>Allow on every visit</strong> (not "Allow this time").
          </p>
        )}
      </div>

      {state === 'granted' ? (
        <p className="mt-5 rounded-xl bg-mint/10 p-3 text-sm text-mint">Done. Your {device === 'camera' ? 'camera' : 'microphone'} is turning on.</p>
      ) : (
        <button
          onClick={ask}
          disabled={state === 'asking'}
          className="mt-5 w-full rounded-[10px] bg-amber px-4 py-3 font-semibold text-ink-950 disabled:opacity-60"
        >
          {state === 'asking' ? 'Waiting for your answer…' : 'Allow access'}
        </button>
      )}
      {state === 'denied' && (
        <p className="mt-4 text-sm leading-6 text-rose">
          Access is blocked. Click the camera icon in this window's address bar (or open the extension's site settings),
          allow camera and microphone, then click Allow access again.
        </p>
      )}
    </main>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<PermissionPage />);
