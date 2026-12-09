---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

`diagnose_request` takes a `url` instead of a request id: Capybara asks for that URL from your computer, without the app's headers or cookies, follows its redirects and tells what the server answers, its status, its main headers and how a text body starts, which is often where a CDN says why it refused. It is meant for what no inspector records, as the images React Native's `<Image>` loads in native code; `get_network` and the empty Network tab of a React Native app now say those images are not recorded, rather than list nothing. Only the computer Capybara runs on can ask for a URL. Read through Metro without the SDK, an Expo app's requests whose response is an image are typed `image`.
