# Composer

## Sub-features

- `send-follow-up` persists a second user message.
- `draft` persists an unsent draft.
- `cancel` cancels an action.

## How to get to it (user POV)

Open the thread from the sidebar.

## Source

- `app/composer.txt`

## Driving it with the harness

- **Submit.** Run `composer send`. The user message appears.
- **Read back.** Run `composer reload`. The user message remains.
