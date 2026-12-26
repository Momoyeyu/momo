Native observation/input uses AIRI's NSWorkspace + CGWindowList + paced Quartz Unicode event approach.
Source: https://github.com/moeru-ai/airi/blob/3ecb515de13d70fe67b74a7fa5a80b9c4e59149e/services/computer-use-mcp/src/executors/macos-local.ts
MIT license retained. momo limits input to a selected existing window, checks the application identity and foreground target, supports a fixed set of navigation keys, and verifies named controls locally. It does not launch applications or execute shell commands.
