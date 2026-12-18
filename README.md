# SimpleSummarizer

SimpleSummarizer keeps long SillyTavern chats from forgetting earlier events.

It groups messages into batches, summarizes them, and puts the useful parts back into context. You can let it run automatically or manage everything from the scroll icon in the wand menu.

Enjoy :) -moki

## Features

- Batch summaries with importance scores, recall keywords, and memorable quotes
- Character memories for private knowledge or limited perspectives
- Emotional recall that can surface one similar past reaction as character subtext
- Optional per-chat Lore tab for manually saved story anchors and other facts
- Automatic processing after a batch is complete
- A comprehensive recap for carrying a story into a fresh chat
- Context Archives for bringing summaries from older chats into a new one
- Optional message trimming to save context tokens
- A separate connection profile for summary generation

The main batch summary covers shared events. Character-only details stay in their character memories so the same information is not repeated in both places.

## Context Archives

Comprehensive summaries contain a complete recap for reading and a prompt-safe backbone made from shared, unrestricted memories. Private or conditional memories stay separate.

If one card plays several people, each person's private memories and quotes keep their in-story owner. A recap with both shared and private material uses a second request containing only the shared batch summaries. An all-public recap takes one request. An entirely scoped chat produces only the full archive recap.

Older recaps labeled **shared text needs review** remain available to read. To use one in prompts again, regenerate it in the source chat or edit its shared text in **Archives**, check the review box, and save. Reviewing saved text uses no model requests.

The Archives tab can bring comprehensive summaries from other chats into the current one. It supports a token budget with priority, balanced, or context-weighted trimming.
When Lore, batches, or pinned quotes are corrected, the saved comprehensive recap is marked for regeneration. An assigned archive with that marker is labeled in Archives and omitted from prompts until its source chat regenerates the recap.
New comprehensive summaries also save a snapshot of reviewable Lore. After assigning a source summary in **Archives**, open **Lore → Import from archive** in the destination chat to select records to copy. Imported records can be edited or deleted without changing the source chat. Active anchors and resolved status carry over; character knowledge stays limited to matching cards. In-story names remain separate from delivery cards during import and editing. A record with any missing audience card or special source delivery rules imports as narrator-only for review. Stale source archives cannot be imported. Older summaries need regeneration in their source chat before they offer Lore.

## Memory storage and transfers

Batches, quotes, character and emotional memories, Lore, suppression records, Summarizer settings, and Context Archive assignments are saved inside each chat's metadata. Saving, exporting, and importing the chat carries that memory with it. New chats do not create separate memory files or an archive index.

Comprehensive recaps share `user/files/archive_summarizer.json`, including their prompt-safe text, Lore snapshots, source identities, and review markers. Archives can read, search, assign, and edit them without fetching their source chat files. The library is cached and saved only when recap content or status changes. Stable IDs and owners distinguish sources; branches receive independent copies and renames preserve source references. Deleting a source chat retains its recap in the library; delete the recap explicitly from Archives when it is no longer wanted.

Open **Memory Storage** in the Summarizer modal to **Export chat with memory**, export a separate memory JSON, import memory into a matching chat, or retry a failed load/save. Regular SillyTavern exports include the per-chat metadata. **Export chat with memory** also embeds the comprehensive recap from the shared library without changing message lines. A memory import checks that its source messages match the open chat. Previous portable JSON and JSONL memory snapshots remain supported. Existing published inline memory and the shared recap library are recognized on chat open.

Metadata edits are coalesced through a short debounce and saved using the host's chat save helper; completed summary generation and full resets await their saves. Recap edits are queued separately, with revision checks to detect stale library saves. Reported save failures retain pending edits for retry. The standard SillyTavern file API does not provide an atomic compare-and-save operation across devices.

## Smart Memory

Each batch can have:

- **Importance** — Higher-value events are more likely to stay in context.
- **Recall keywords** — Matching words or phrases help rank all eligible memories, including those without keyword-only delivery. Roughly half the available middle slots favor useful scene connections; the rest favor keywords and importance. A bounded ranking query preserves both the beginning and ending of long recent messages, with more weight on newer contributions. Keyword-only delivery keeps its existing activation window.
- **Character memories** — Facts, reactions, and quotes known only to named people in the story. Linked cards control delivery; their labels do not add other people to the knowledge audience. Use the batch editor to correct names and linked cards when group identities need review.
- **Personal importance** — A character memory can have its own 1–10 importance score. Among similarly relevant private memories, a meaningful personal event can rank above its batch's overall story importance. Edit it in Character Memory; an unset score uses batch importance. Knowledge and delivery rules still apply.
- **Private recall** — Up to three relevant character memories can return even when their parent summaries are omitted, within a small approximate allowance. Source validity, keyword rules, card/tag restrictions, and knowledge audiences still apply. The optional Shared Memory Allowance also caps these records.
- **Emotional recall** — New batches record per-character valence, arousal, control, and response patterns. One older reaction with similar emotion and a matching topic may return as optional subtext. An echo already fully represented in selected memory for that same character is omitted.
- **Card and tag rules** — Limit a memory to selected character cards or SillyTavern tags.

Older batches still work and default to normal shared memory. They gain emotional metadata when regenerated; no background backfill or extra per-reply model request is used.

New character memories also receive personal importance during the same batch request. Memories for people with different perspectives or personal stakes stay separate. Manual character-memory edits, including personal scores, survive regeneration.

Memory labels show source message ranges rather than guessing elapsed story time. Lore can omit an identical complete statement already present in its selected source memory with the same knowledge audience; paraphrases and different perspectives remain separate. This changes prompt selection only and does not merge or delete saved records.

## Lore (optional)

With **Save AI lore from new batches** enabled, a new Lore entry can resolve an earlier source-linked detail when the new messages establish a completion, cancellation, correction, or replacement. The entry cites message numbers and names the earlier record. Knowledge and delivery scopes must match exactly; an outcome learned by one person cannot close a fact for everyone else. Unlinked manual Lore remains under manual control. The model judges whether cited prose supports an outcome; citations do not prove what each person witnessed.

Resolved details stay in Lore history and leave active recall. Dirty, suppressed, or removed resolving batches stop applying their links. Correcting an earlier record invalidates links to its old version; editing the outcome clears its outgoing links. Comprehensive archive snapshots retain the effective active/resolved state without carrying source-chat links into the destination. Existing batches gain these links only when regenerated, and no additional model request or embedding service is used.

Open the **Lore** tab to add or edit important story details. Turn on **Inject lore for this extension** to recall them. Active anchors are considered even when their original batch is omitted; other records return when recent chat mentions related terms. **Review recall choices** shows which records were included or skipped and why. Lore has its own small token allowance and never writes to SillyTavern Lorebooks.

In **Settings → Prompt Injection**, an optional **Shared Memory Allowance** caps the approximate combined size of batch summaries, character memories, pinned quotes, Lore, and Context Archives. It considers the newest batch first, then pinned quotes and other recent batches, reserves room for Lore and assigned archives, and shows budget omissions in the Lore preview. Set it to 0 to use the existing separate limits. The allowance is an estimate based on text length, not a model-specific token count.

In **Batches**, select several cards to delete their summaries for later regeneration or suppress them. Suppressed batches stay skipped by Process All until their source messages change, and can be regenerated manually. Their raw messages leave context when normal message trimming reaches them. Either action removes untouched AI Lore from those batches; user-edited Lore stays visible but pauses recall until reviewed.

The batch editor lets you select and remove several memorable quotes before saving the batch. In **Pinned Quotes**, select quotes from multiple batches to unpin or delete them together.

**Save AI lore from new batches** is a separate, optional setting. It asks the same batch-summary request for up to three durable facts, so it does not make an additional model call per batch or per reply. Suggestions are saved with their source batch and shown in the Lore tab for review. Regenerating a batch replaces only its untouched AI suggestions; manually created or edited lore stays intact. Deleting an AI suggestion suppresses the same or closely reworded fact if its batch regenerates, and **Allow them again** clears that suppression. Matching is deliberately conservative; substantially different phrasing can still create duplicates. Review generated facts and who knows them before relying on them. Older batches need to be regenerated to get AI suggestions.

## Settings Worth Checking

- **Batch Size** — Messages per batch; 6 by default. Changing it after processing clears that chat's summaries so ranges cannot overlap.
- **Auto-Process and Buffer** — Summarize completed batches while leaving the newest messages alone.
- **Message Trimming** — Hide older messages only after summaries cover them.
- **Connection Profile** — Let summaries use a cheaper or faster model.
- **Show Summaries in Chat** — Show or hide batch markers.

## Macros

Drop these into prompts, world info, or author's notes:

- `{{comprehensive_summary}}` — Prompt-safe story backbone
- `{{comprehensive_summary_with_quotes}}` — Backbone plus pinned shared quotes
- `{{comprehensive_archive_summary}}` — Complete recap, including scoped memories
- `{{batch_summaries}}` — Currently eligible batch and character memories
- `{{batch_count}}` — Number of processed batches

## Slash Commands

- `/summarizer-modal`
- `/summarizer-toggle`
- `/summarizer-process`
- `/summarizer-comprehensive`
- `/summarizer-view-comprehensive`
- `/summarizer-status`
- `/summarizer-clear`

## Installation

Open **Extensions → Install Extension** in SillyTavern and paste:

```
https://github.com/mokimoko/SillyTavern-SimpleSummarizer
```

Reload SillyTavern if prompted.

## Notes

- Auto mode is off by default.
- Editing or swiping a summarized message marks its batch for rebuilding.
- Deleting a message rebuilds that batch and every later batch because message indexes shift.
- Full archive recaps are not prompt-safe; use the normal comprehensive-summary macro in prompts.

See [CHANGELOG.md](CHANGELOG.md) for release notes.

## License

MIT. See [LICENSE](LICENSE).
