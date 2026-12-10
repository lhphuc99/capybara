// A service worker as small as one can be, for the Storage tab's list of service workers.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
