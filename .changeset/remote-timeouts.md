---
"@pz4l/tinyimg-cli": patch
"@pz4l/tinyimg-vite": patch
"@pz4l/tinyimg-webpack": patch
"@pz4l/tinyimg-rsbuild": patch
---

Add configurable timeouts and redacted compression diagnostics. Retry transient downloads without resubmitting uncertain uploads. Allow active downloads to continue while data arrives, respecting explicit timeout limits.
