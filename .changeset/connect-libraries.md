---
"capybara-devtools": minor
"@capybara-devtools/protocol": minor
"@capybara-devtools/core": minor
"@capybara-devtools/web": minor
"@capybara-devtools/react-native": minor
"@capybara-devtools/ui": minor
"@capybara-devtools/desktop": minor
---

Stores that report through the Redux DevTools extension's `connect()` no longer all show under Zustand. The SDK tells which library connected from where the call came: zustand's `devtools()` stores stay under Zustand, Valtio's `devtools()` show under Valtio, jotai-devtools' `useAtomDevtools` and `useAtomsDevtools` under Jotai, and those of other libraries, or of the app itself, under Other stores. Store ids follow the group (`valtio:1`, `jotai:1`, `devtools:1`). On React Native, whose stack traces name only the bundle, zustand and jotai-devtools are told by the names of their functions, and a store whose library cannot be told stays under Zustand, as before.
