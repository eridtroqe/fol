// How the download of the speech and translation models is going, in words.
// Shared by the settings page, the popup and the content script. `status` is
// chrome.storage.local "modelDownload" (see audio/offscreen.js).
function folModelStatusText(status, long) {
  if (!status) return long ? "The speech and translation models will be downloaded once, the first time they are needed." : "";
  if (status.state === "checking") return "Checking the speech and translation models…";
  if (status.state === "downloading") {
    const which = status.count > 1 ? ` (${status.index} of ${status.count})` : "";
    return `Downloading the ${status.label}${which}… ${status.pct || 0}%` + (long ? ". This happens only once; you can keep using your browser." : "");
  }
  if (status.state === "failed") return "The models couldn't be downloaded" + (long ? ` (${status.error}). fol tries again when the browser starts, or press the button below.` : ".");
  return long ? "Everything is downloaded: videos start without waiting for a download." : "";
}
