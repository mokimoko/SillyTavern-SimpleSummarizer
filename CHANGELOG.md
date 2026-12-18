# Changelog

## 1.3.4 — 2026-12-17

### Batches and generation

- Added TauriTavern **Model Only** connections for batch summaries and comprehensive recaps.
- **Process All** can run in the background with a direct Connection Manager or Model Only connection. Return to chat and reopen **View Progress** at any time. The Batches tab updates as each batch finishes.
- Fixed the “No messages found for batch” error when all available source messages are hidden. Manual **Regenerate** asks whether to use them for that request. The messages stay hidden in chat, and automatic processing and **Process All** still exclude them.
- Added bulk deletion and suppression. Deleted batches can be rebuilt. **Process All** skips suppressed batches until their source changes, and you can regenerate them manually at any time.
- Prevented overlapping processing runs and improved detection of batches affected by edits, swipes, and deletions. Each chat keeps its own batch size. Changing it clears that chat’s existing batches so the new ranges can be rebuilt.

### Summaries, quotes, and character knowledge

- Revised the main summary prompt to follow events in message order, paraphrase dialogue, and capture the meaning of teasing without turning exaggeration into a commitment.
- Updated prompts to keep the persona’s silent plans, thoughts, and flashbacks out of shared summaries. Character memories now ask the model to check how each person learned a detail. Emotional memories ask for reactions shown in the scene.
- Clarified how to preserve attribution, uncertainty, denials, and the distinction between plans and completed events in summaries, Lore, and recaps.
- Updated quote selection to recognize memorable jokes, affectionate teasing, and potential inside jokes alongside serious moments. Quote context now asks for what prompted the line.
- Fixed bracketed speaker names such as `[Name]` in generated quotes. Existing unedited batches get the same cleanup when the chat opens.
- Improved speaker and memory attribution for cards that portray several people. Story names identify who spoke or knew a detail. Card and tag settings control delivery. The user persona is excluded from generated character-memory recipients and emotional-memory subjects.
- Added a searchable quote browser in **Pinned Quotes**. Pin, unpin, or delete quotes across batches, or remove several quotes at once in the batch editor.

### Memory and recall

- Added optional personal importance scores for character memories and per-character scores for valence, arousal, and dominance. Review scores and reactions in **Character Memory**. Manual corrections survive regeneration.
- Both features use the existing batch request. Regenerate older batches to add scores. Emotional recall can surface one older reaction when both topic and emotion match, skipping reactions already covered by selected memories.
- Up to three relevant character memories can return even when their parent summaries are omitted. Personal importance helps rank them within existing knowledge and delivery rules.
- Improved scene matching using recall keywords and excerpts from the last four visible messages. Newer messages carry more weight, and long messages contribute both their beginnings and endings. Roughly half the middle slots favor scene matches, with importance and rotation filling remaining space.
- Added an optional **Shared Memory Allowance** for summaries, character memories, pinned quotes, Lore, and Context Archives. Factual memories take priority over emotional recall when space is tight.
- Memory labels now show source message ranges. Batch generation keeps the original message numbers across hidden messages, and history trimming keeps at least ten recent visible messages.

### Lore

- Added a **Lore** tab for story facts and ongoing motives. Add records manually or enable **Save AI lore from new batches** to collect suggestions during summarization. **Review recall choices** shows which records entered the prompt and why.
- New outcomes can resolve earlier Lore when the source messages support the change and the same people have access. Resolved records remain in history with source citations. Editing or removing the supporting information invalidates affected links.
- Fixed generated Lore being dropped when entries had different audiences. Duplicate details are omitted from prompts only when the same statement already appears in selected source memory for the same audience.
- Added **Import from archive** for selected Lore from comprehensive recaps. Imports preserve resolution history and use narrator-only access when an audience is incomplete or delivery restrictions need review.

### Storage and archives

- Moved batches, quotes, character and emotional memories, Lore, per-chat settings, and archive assignments into chat metadata. Regular chat exports carry this data with them.
- Renamed **Memory Files** to **Memory Storage**. **Export chat with memory** also includes the comprehensive recap. Memory imports check that the source messages match the open chat.
- Existing inline memories and matching portable snapshots embedded in chats load automatically. Chats using the unpublished per-chat file layout require a separate migration with a backup.
- Comprehensive recaps, shared prompt text, Lore snapshots, and review status now use one cached library in `user/files/archive_summarizer.json`. Renaming a chat preserves its links, branches get independent copies, and deleting a chat retains its recap.
- Correcting source memories flags the affected recap for review and keeps it out of prompts until regenerated. Save failures retain pending edits for retry.

### Interface and performance

- Split the editor into **Batch** and **Character Memory** tabs with a stable height. Character and emotional memories appear side by side.
- Restored left-aligned batch labels, moved empty-state messages toward the top, compacted the archive editor, and placed **Memory Storage** after **Settings**.
- Reduced repeated work when rendering long chats and ranking memories. Improved prompt cache invalidation, prevented stale updates, and escaped generated and profile text in the interface.
- Changed the project license to MIT.

## 1.2.0

- Added importance scores and keyword-based recall for batches.
- Added character memories with private quotes and card/tag delivery rules.
- Added prompt-safe comprehensive backbones for archives and macros.
- Updated the batch editor with searchable character, card, and tag pickers.
