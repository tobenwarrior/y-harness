---
kind: upgrade-guide
description: Conversation sizes the transcript automatically and removes the client widthControls position.
---

# Automatic chat content width

## Change

The main transcript and composer adapt to the workspace column. The browser ignores the old `dsh.conversation.contentWidth` preference. The `conversation.content` Factory drops its `widthControls` local position and the `@yharness/client-ui-conversation/client` entry drops its associated types.

## Migration

1. Remove `slots.widthControls` from custom `conversation.content` Factory calls. Remove imports of `ConversationWidthControlsInputProps` and `ConversationWidthControlsProps`.
2. Confirm that resizing the window or sidebar adapts the chat content width automatically. Existing browser profiles pick up the automatic width on load.
