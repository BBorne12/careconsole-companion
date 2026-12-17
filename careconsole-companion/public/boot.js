// Runs before the app: catches the browser's install prompt (it can fire before app.js loads) and
// registers the service worker that makes the app installable and shows notifications.
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  window.__installEvt = e;
  window.dispatchEvent(new Event('cc-install-ready'));
});
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(function () {});
}
