---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

The React Native SDK records the images `<Image>` fails to load, which React Native fetches in native code that no inspector sees. Each shows in the Network tab as an `image` row with its status, as 403 or 404, or the native error, on iOS with the response headers, and as a warning in the Logs tab. **Find out why** on that row, and `diagnose_request` with its id, ask for the image's URL from your computer and show what the server answers. Images that load are not recorded unless `init()` has `network: { images: 'all' }`, since a list of pictures would fill the history logs and requests share; `images: false` turns the watcher off. It puts a component of its own in place of `react-native`'s `Image` export, which calls the app's handlers too and calls React Native's own `Image` within itself, so an image is no component more for React to render; `ImageBackground`, `Animated.Image`, `expo-image` and `react-native-fast-image` are not watched. `@capybara-devtools/react-native` now lists `react` as a peer dependency, which every React Native app has. Checked with Expo Go 57 (React Native 0.86) on an iOS simulator and an Android emulator, and with Expo Go 58 (React Native 0.88) on a Pixel 7: the failed images showed with their status, and the app's own handlers still ran. What watching costs showed only on the phone, in a development build: 500 images mounted at once in a View took about 20 ms longer (0.04 ms an image; medians of 10 runs, 178 and 157 ms), and a FlatList of 500 the same within what the runs vary by. For an app on an Android emulator, checking a URL on 10.0.2.2 now asks 127.0.0.1, which is that address seen from the computer, and says so.

With `fetch` in the SDK, the Response tab of a text body still arriving shows the parts that came so far again, as it did before parts moved to the Events tab.
