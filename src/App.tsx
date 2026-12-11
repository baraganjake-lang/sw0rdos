/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export default function App() {
  return (
    <iframe
      src="/wisp-os.html"
      title="sw0rdOS"
      className="w-full h-full border-0 block"
      allow="microphone; fullscreen; autoplay; gamepad; clipboard-read; clipboard-write"
      onLoad={(e) => {
        e.currentTarget.focus();
      }}
    />
  );
}
