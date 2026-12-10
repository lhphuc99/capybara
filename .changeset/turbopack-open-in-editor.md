---
"capybara-devtools": patch
---

Open in editor finds the files of a Next.js app inside a monorepo. Turbopack names them from the root of the workspace, above the app, while Next.js opens files from the app's folder, so the Performance tab's links found nothing there; Capybara now tries the name from each folder up, and remembers the one that worked.
