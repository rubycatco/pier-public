# Pier UI Kit

Use the kit for every screen. The page owns the data, actions and layout. The kit owns the appearance and shared interactions. When a control is missing, extend the kit and use the extension in the same PR.

Import directly from [bits.tsx](src/ui/bits.tsx) for presets, icons and badges, [kit.tsx](src/ui/kit.tsx) for interactive controls, [kitSelect.tsx](src/ui/kitSelect.tsx) for `Select` and `SuggestInput`, and [Segmented.tsx](src/ui/Segmented.tsx) for local choices. Keep native semantics. A class preset goes on the element that already has the right browser behavior. Nothing of the first screen imports `kitSelect.tsx`: it and its part of Base UI load with the pages that use them.

**Try a control locally.** In a checkout with `packages/web/kit.html`, run `pnpm --filter @pier/web dev` from the repository root. Open `/kit.html` on the local Vite URL. To compare both themes at phone width, open `/kit.html?scheme=both&width=390#PRIMARY_BUTTON`. The examples in `packages/web/src/kit/` use the real components and need no Pier server.

## One look

The presets follow these rules, so a page never restates them. The theme variables are in [index.css](src/index.css).

| Part | Rule |
| --- | --- |
| Corners | Square. Only what is round by nature stays round: a portrait, a status dot, a radio mark (`rounded-full`). The radius scale is zero. The one exception is a reply's bubble in a channel (`MESSAGE_ROW.reply`): its round corners tell it from a Task's stub. |
| Lines | The dark `border-line` goes around what can be pressed or typed in, and around a card or a list (`PANEL`, `LIST_PANEL`). The light `border-hairline` separates the rows inside and frames what is set in a card or a message (`INSET`, `EMPTY_LIST`). Both are 1px. No card has a shadow. |
| What floats | A menu, a dialog, a toast or a bar over the text is paper in a 2px dark line with one short solid shadow under it (`SURFACE`). Nothing else has a shadow. What slides in from an edge has the line on its open side and no shadow: `BOTTOM_SHEET`, and a side pane over the page. A dialog has a serif `DIALOG_TITLE` and dims the page with `BACKDROP`. The row under the pointer or the arrow keys has an `ink-100` fill (`MENU_ITEM`). A tip is solid ink. |
| Sky | The top 52px of the window are one sky over one line of sea, from the rail through the sidebar to the page’s header and a pane beside it, or one that covers the page. The lower edge of the header is the horizon, so a header keeps to one line and its filters go below. On a phone, with nothing beside the header, the horizon is under a channel’s views. Every page gives the sky, last in its header: `PageHeader` has the calm one, and a header of another make takes `CalmSky`, such as a channel’s, the same over its messages, Board and Docs. Only the Board has a time of day, with `PageSky`: Overview is the morning, with a boat for each Task under way, Decisions the sunset, in a channel too, and Review the night. While a page loads, `PageSkyAhead` keeps the sky, in the `top` of its `LazySlot` or in the page’s own place. `SkyStrip` shows the part behind a surface of the frame. Nothing moves, and nothing is painted behind words and buttons. Below the horizon everything is paper, and the rail is water. |
| Paper | Every page is `bg-paper`. Keep white for what needs it, such as a QR code or a mark on a photo. |
| Titles | One style for the title of a section on every page and pane: `SECTION_TITLE`. A group inside it has a `GROUP_LABEL` in ordinary letters, never small capitals. |
| Main action | Solid ink, one in a view: `PRIMARY_BUTTON`. |
| Hover | An `ink-100` fill, with no change of line. What is on keeps its own fill under the pointer. |
| Selected | A tab has an ink line under it (`tabClass`, `segmentClass`). A row or a tile has an `ink-100` fill (`LIST_CHOICE`). A picture in a strip has a thicker line around it (`PICTURE_CHOICE`). A button that is on has an `ink-200` fill (`PRESSED_BUTTON`). A filter that is on has a check (`CheckSquare`). |
| Keyboard focus | A 2px `--color-focus` outline. A row that fills its list keeps it inside with `focus-visible:-outline-offset-2`, since the frame cuts off what is outside. The line of a field gets thicker instead. |
| Disabled | The solid button turns gray. Everything else fades to 55%. |
| Color | Blue marks what is unread, and links. A passage that a comment quotes is a link to it, and selected text keeps the browser’s blue. Blue never marks the main action, a selection, focus, progress or an amount. What is in progress is a dark chip (`TONE.active`), an amount is an ink bar (`METER_FILL`), and only an agent at work right now is purple (`text-working`). A chart takes several colors only to tell its series apart. Red and amber are in [Look](AGENTS.md#look). |

## Choose by job

| I need to… | Use | See it in context |
| --- | --- | --- |
| Title a page and go back | `PageHeader` holds a `PAGE_TITLE` or a `PAGE_REF` for a Task or Doc number, with `BackLink`. Use `CONTENT_TITLE` below it for a full Task or Doc title. Use `ReturningBackLink` to return to the list that opened the page on a phone. | [Runs](src/ui/Runs.tsx), [Conversation](src/ui/Conversation.tsx) |
| Head a channel’s messages, Board or Docs | Put `CHANNEL_STRIP` on the header, then the channel’s icon, a `PAGE_TITLE` and `ChannelCells`, which draws the three views and the guide. On a wide screen each is a cell, with a light line between them from the top of the strip to its lower edge. The thick line under the open view lies on that edge. The guide is a `REF_STUB` whose mark is the word Guide. Put what belongs to one view, such as the way out to all channels and the main action, at the right end, and its filters and tabs on a row below. Wrap the header and `ChannelViewPhoneRow` in a `channel-top`: its own width decides what fits, since a pane may stand beside it. Below 60rem the guide goes, `strip-words` go and a `strip-icon` takes their place. Below 34rem, and on a phone, the views have a row of their own. The name’s room does not depend on what is at the right end, so the views keep their place from one page to the next. | [Conversation](src/ui/Conversation.tsx), [Channel heading](src/ui/ChannelViewHeading.tsx), [Board](src/ui/Board.tsx), [Channel sample](src/kit/channelSamples.tsx) |
| Submit, cancel or offer equal choices | `PRIMARY_BUTTON` for the main action, `QUIET_BUTTON` for a secondary action, `OUTLINE_BUTTON` for peers. Pair `PRESSED_BUTTON` with the active state. Use `DANGER_BUTTON` to confirm an irreversible action: an amber outline, never red. | [Manage computers](src/ui/ManageComputers.tsx), [Board review](src/ui/BoardReview.tsx) |
| Ask for something on a page the harbor fills | `SHEET` around the form, with a `SHEET_TITLE`, `SHEET_FIELD` for inputs, one `SHEET_BUTTON` and `SHEET_LINK_BUTTON` for what else can be done. Leave the button enabled and mark the fields `required`, so the browser says what is missing. Elsewhere use the ordinary fields and buttons. | [Sign-in card](src/ui/AuthCard.tsx), [Sign-in](src/ui/Login.tsx) |
| Act inside a line of text or with just an icon | `INLINE_QUIET_BUTTON` for text. Use `Icon` inside `ICON_BUTTON` or the tighter `ICON_BUTTON_SM`. Give the button an `aria-label`. `Tip` repeats it on hover and focus. | [Task labels](src/ui/TaskLabels.tsx), [Attachments](src/ui/Attachments.tsx) |
| Show a short label or count beside icon buttons | Use `ICON_LABEL_BUTTON` and the default 16px `Icon`. It shares its height and hover state with `ICON_BUTTON`. Keep standalone counts on `COUNT_BUTTON`. | [Usage](src/ui/ConversationUsage.tsx), [Unread threads](src/ui/UnreadThreads.tsx) |
| Toggle a panel with an icon | `ICON_TOGGLE_BUTTON` takes its selected appearance from `aria-pressed`. Use `Icon` with an accessible button name and a `Tip`. | [Conversation](src/ui/Conversation.tsx), [Side pane](src/ui/SidePane.tsx) |
| Open one thing in place inside a message or a card | `INSET_ROW_BUTTON` on a full-width button with `aria-expanded`, or on a link when there is nothing to open. Start with an `Icon`, or with the `RefStub` of the Doc or Task it is about, let the name be cut (`min-w-0 flex-1 truncate`) and keep what follows whole. Put the details right under it in a hairline frame without a top line. | [Changed Docs](src/ui/DocChangeLines.tsx) |
| Expand list rows in place | Put `Disclosure` rows in a `LIST_PANEL`. The `label` and optional `detail` stay visible. Each row opens independently and retains its contents when closed. | [Channel details](src/ui/ChannelDetailsPane.tsx) |
| Enter text or pick one value | `FIELD_LABEL`, `FIELD`, `FIELD_HELP` for inputs and text areas. Give `Select` a `label`, `value`, `options` and `onChange`. Use `FIELD` in forms, `FILTER_SELECT` beside a text field and `QUIET_SELECT` for a row of toolbar filters. `NativeSelect` is the browser’s own, only for a choice that has to work before the page’s effects have run. An option’s `triggerLabel` shortens its name in the toolbar while keeping the full menu label. For free text with suggestions use `SuggestInput`. Use `SEARCH_FIELD` on a list filter with a leading search icon and a clear button. | [New Task](src/ui/NewTaskDialog.tsx), [Docs](src/ui/Docs.tsx), [Folder](src/ui/DocFolder.tsx) |
| Switch views or follow a link | `Segmented` for a local value. For bookmarkable views use `SEGMENT_GROUP` and `segmentClass(active)` on links. For the sections of a page or a pane, on the line under its title, use `tabClass(active)`. The row sets the gaps and the text size. Use `LINK` in prose, `LINK_BUTTON` to show the rest of a text in its place and `TEXT_BUTTON` for words that lead to another place on the page. | [Agent memory](src/ui/AgentMemory.tsx), [Threads](src/ui/Threads.tsx), [Manage](src/ui/Manage.tsx) |
| Turn a filter on or off | Put `CheckSquare` before the words in a `QUIET_BUTTON` with `aria-pressed`. | [Activity](src/ui/Activity.tsx) |
| Navigate a grouped list | Use `navRowClass` inside an `@container` for a jump button (`"jump"`), a collapsible group (`"heading"`), a link (`"item"`) and a disclosure (`"more"`). Give the link a `group` parent with a sibling `"action"` icon button for hover and keyboard focus. Keep that action available on touch in the destination. | [Sidebar](src/ui/Sidebar.tsx), [Navigation sample](src/kit/controlSamples.tsx) |
| Link to a few places | `PlaceLinks` from `kit.tsx` with a `label` and `links`, each with `href`, `icon`, `label`, `current` and an optional `count` (omit at zero). The icons share a 36px row by default. Use `vertical` to stack the links in a rail with a `compact` `Wordmark`. Each accessible name appears on hover or focus. The current link has an underline or a theme marker. The count, of what is at work, hangs off the top right corner of its icon in `text-working` and leaves the icon in line with the others. On a colored row such as the sidebar’s water, set the row’s ink and working variables in the theme instead of coloring the links. Use `tipOffset` to clear a marker above the row. | [Sidebar rail](src/ui/SidebarWharf.tsx) |
| Ask the reader something | `QUESTION_BOX.yours` surrounds a request and `QUESTION_BOX.title` holds its question. End a question to the reader in the red dot with `<AskedOfYou text={…} />`, or `youDot` on `Markdown`, only while `waitsOnMeNow`. Leave it off a question to someone else or one put off with Later. Use `QUESTION_BOX.frame` for a fixed heading with a scrolling body and `QUESTION_BOX.others` for a request to someone else. `TaskRequests` stacks one for each thing a Task asks. The solid `ANSWER_BUTTON` sends or approves. The outlined `DECLINE_BUTTON` declines. | [Task request](src/ui/TaskWaitingBox.tsx), [Board decisions](src/ui/BoardDecisions.tsx) |
| Offer ready answers to a question | Put `OptionRow` choices in `ANSWER_GRID`. Put an `ANSWER_BUTTON` and a `DECLINE_BUTTON` that decide at once in a wrapping row, with only their words. Use `tap="one"` with a named radio group and `tap="any"` for checkboxes. Put `SendsAtOnce` above immediate answers with `tap="send"` and use `tap="open"` for `Other…`. Keep one way to write an answer when a tap sends it. Three or more questions come one at a time under a row of `stepClass` buttons, with one button that says `Next` and then sends. | [Question card](src/ui/QuestionCardForm.tsx), [Ready answers](src/ui/WaitingOptions.tsx) |
| Show what is known about one thing | `Facts` with a `Fact` for each name and value. The names line up with no width given. Give `Facts` only its margin. | [Run details](src/ui/ConversationRunPanel.tsx), [Usage details](src/ui/ConversationUsageDetails.tsx) |
| Frame something | `PANEL` around a card or a form that stands by itself, `INSET` around what is set inside one, such as a quote, code or a preview, and `NOTICE` for a box that says something went wrong or needs care, or `NOTICE_BAR` across a page or a pane. Add only the padding and text size. | [Agent memory](src/ui/AgentMemory.tsx), [Usage](src/ui/UsageSummary.tsx) |
| Title a section of a page or a pane | `SECTION_TITLE` on the heading. Name a group inside it with `GROUP_LABEL`. | [Settings](src/ui/Settings.tsx), [Agent details](src/ui/AgentDetails.tsx) |
| Show a list, an empty page or an error | `LIST_PANEL` around rows, `EMPTY_LIST` for a successful empty result, `PAGE_NOTICE` for a page message, `ALERT` with `role="alert"` for a failure, or `ALERT_TEXT` where the size is the page's own. Keep the recovery action reachable. | [Threads](src/ui/Threads.tsx), [Conversation](src/ui/Conversation.tsx) |
| Identify a computer | Use `ComputerIcon` with `src={computerDevice(runner.machine.device).src}` and `tone={status.dotTone}`. Put the device label and status text beside it. | [Computers](src/ui/ComputerCard.tsx) |
| Identify a person or agent | Use `Avatar` beside their name. Pass `runtime={actor.runtime}` on agent portraits in conversations, direct message lists and details. Leave it off stacked portraits, receipts and rows that already name the runtime. Beside a message use `size="message"`. It grows from 28px to 32px when the list reaches 34rem. On a line of text use `size="line"`, always 20px. | [Messages](src/ui/MessageList.tsx), [Direct messages](src/ui/Sidebar.tsx), [Agent details](src/ui/AgentDetails.tsx) |
| Add a row to a conversation | Use `MESSAGE_ROW.row` with a `mark` beside the `words`. Inside the latter put a `byline` with the `name`, time, optional `unread` label and `menu` above the text. A continued message keeps its time in the space for the portrait. Put the channel delivery count (`receipt`) beside the time and keep live transcript buttons beside it. While its one recipient waits for a Run, the count gives the reason, with a `BusyPlace` link to where the agent is busy. Each kind of row in a channel has a shape of its own: words said there stand bare in the darkest text, a reply is a filled bubble, a Task starts with an outlined stub and a release is a line across the list. Use `MESSAGE_ROW.reply` with `read` or `newReplies` for the bubble of the thread link (`preview`). It is as wide as its words and keeps its round corners. Put it in a `replyArea`, so that the rest of its row opens the same page. A lone reply naming its author's active Task can share one bubble (`joined`) with `sharedProgress`. Keep the two links separate. Put a Task's mark and number in a `stub`. Fold only a simple acknowledgement into the reply count. With Tasks, put the reply row, each `MESSAGE_ROW.progress` link (stub first) and a final row of closed Tasks directly in `MESSAGE_ROW.branches`. Omit the branches for a reply alone. Put a release, or a group of them, on a `MESSAGE_ROW.line` with `fold` on its button. Open, the heading takes the usual `row` with an empty `mark`. Use `branchFold` on each nested toggle and `detail` for the links it reveals. Use `aria-expanded` on each button. | [Messages](src/ui/MessageList.tsx), [Task updates](src/ui/TaskUpdates.tsx), [Releases](src/ui/ReleaseRows.tsx), [Follow-ups](src/ui/FollowUpRow.tsx) |
| Name a Task, Doc, message or channel | Write the reference in Markdown, which draws it as a stub: a mark, a dashed tear and the number. In a row or a header use `RefStub` with the `text`, and `href` for a link. Its Task mark is plain, because most rows say how the Task stands. Where the row does not, pass `live`. A stub adds no height to its line and copies as the full reference. Never write a number in `font-mono` by hand. | [Markdown](src/messages/Markdown.tsx), [Docs row](src/ui/DocsRow.tsx), [References](src/ui/References.tsx) |
| Say how Tasks stand | Use `STATUS_ROW` for a standalone short note. It sizes to the Task's stub, assignee, progress and age. `ShortTaskLines` groups several such notes. | [Messages](src/ui/MessageList.tsx), [Threads](src/ui/ThreadRow.tsx), [Channel details](src/ui/ChannelDetailsPane.tsx) |
| Show Tasks in the order they are done | `TASK_ROUTE` draws a route between two light lines (`frame`). Each `chain` on the `strip` holds Tasks that depend on each other. Put each stub in a `stop`, with a `line` before it only when that Task needs one on its left. Tasks with no order between them are chains of their own, with no line. `routeStubClass(underWay)` gives a stub its dark frame while the Task is in progress or waits. `YouDot` takes the place of its mark when the Task waits on the reader. Fold what does not fit into a `CHIP_BUTTON` such as `+11 later`. In a list, `drop` leads a line down to the next row. | [Doc progress](src/ui/OutcomeProgress.tsx) |
| Show how much of a limit is used | `METER_FILL` by level, `normal`, `high` or `full`, on the filled part of the bar. | [Runtime usage](src/ui/RuntimeUsage.tsx), [Accounts](src/ui/AccountsUsage.tsx) |
| Open a detail beside a list, or pick one tile | Apply `LIST_CHOICE` to the link or button. Set `aria-current="true"` on the open item, which can also be a static label, or `aria-pressed` on a choice. | [Threads](src/ui/ThreadRow.tsx), [Requests](src/ui/BoardDecisions.tsx) |
| Open something under a line of a Doc | Add its kind to `UnderItem` and open it with `toggle` from `DocUnderContext`. `Under` is the place below a paragraph, heading, list item or table row. Put what opens in an `UnderFrame`: the reference first, its close button last, a light line around it, and with `asks` the dark one of a question to the reader. Only the reader sees it, and it closes when its line is gone, so keep what they write in a store and not in the panel. What can be answered there has a `data-under-request` around it, so that no second tap answers the next one. | [Under a line](src/ui/DocUnder.tsx), [Section](src/ui/UnderSection.tsx), [Task that waits](src/ui/UnderTask.tsx) |
| Group rows under a heading | Use `GROUP_HEADING` for the group's name and count and `GROUP_ROWS` to space the rows below. Inset the heading and rows by the same `0.5rem`. | [Board overview](src/ui/BoardOverview.tsx), [Review](src/ui/BoardReview.tsx) |
| Show counts, activity or state | `UnreadBadge` takes `unread` with `count`, `capped` and `mentioned`. It is red when `mentioned`. `ActionBadge` takes an `indicator` for what waits on the reader, in red. `YouDot` marks a single row that waits on them, in the place of a 14px icon. Give it a `label` unless the words beside it say so. Name a queue with `<ActionBadge indicator={action} label="Decisions" />` in a navigation row. On the desktop rail both badges take `compact`, which keeps the label accessible and shows just the count or mention. Use `Working` with a `label` for work in progress, `CHIP` with a `TONE` for state, `CHIP_BUTTON` for a `+N` that opens the rest or a chip that filters with `aria-pressed`. | [Sidebar item](src/ui/SidebarNavItem.tsx), [Activity request](src/ui/ActivityRequestRow.tsx), [Activity row](src/ui/ActivityRow.tsx) |
| Offer more actions, open a dialog or report a failure | `MoreMenu` takes a `label` and `actions`. Give `ModalDialog` a `title`, `open` and `onClose`. Use `reportFailure(what, why)` for a toast; `toasts.add` takes `actionProps` for one button in it. The app provides `KitProvider` once. | [Board actions](src/ui/BoardHeaderActions.tsx), [Usage](src/ui/ConversationUsage.tsx), [Channel roster](src/ui/ChannelRoster.tsx) |

### Pixel icons

Choose a name from [Icon in the gallery](src/kit/controlSamples.tsx). Use `<Icon name="docs" />` at 16px or `className="size-3.5"` at 14px in a tight row. The button or link provides the accessible name. For a status whose color matters, use `<Icon name="thread" monochrome className="size-3.5 text-you" />` as in [ThreadMark](src/ui/ThreadMark.tsx).

Draw new marks in [icons.ts](src/ui/icons.ts) with horizontal and vertical steps on a 16 × 16 grid. The first path must read alone in the surrounding text color. Use even-odd holes for counters. Add optional colored paths in paint order using the theme tints. Forced colors hide those paths. Check the silhouette in the gallery beside the full-color icon.

### A field and actions

In a form with an existing submit handler, give the field its width and put the spacing **between** actions on their parent. The presets supply padding, type, colors and states.

```tsx
import { FIELD, FIELD_LABEL, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";

function TitleFields({ busy, cancel }: { busy: boolean; cancel(): void }) {
  return (
    <>
      <label className={FIELD_LABEL} htmlFor="title">Title</label>
      <input id="title" name="title" className={`${FIELD} mt-1 w-full`} required />
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={cancel}>Cancel</button>
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>Save</button>
      </div>
    </>
  );
}
```

### The same appearance with two behaviors

`Segmented` renders buttons with `aria-pressed` for a value that changes in place. Threads gives each view its own URL. A reader can open one in a new tab, bookmark it or go back. Both use the same segment styles.

```tsx
<Segmented label="View" options={views} labels={labels} value={view} onChange={setView} />;

<nav aria-label="Which threads to list" className={SEGMENT_GROUP}>
  {views.map((item) => (
    <a key={item} href={urls[item]} aria-current={item === view ? "page" : undefined} className={segmentClass(item === view)}>
      {labels[item]}
    </a>
  ))}
</nav>
```

## Extend the kit

1. Check a similar screen and say what the nearest control lacks. Try the existing size and state variants first. Keep page names and business data out of the shared API.
2. For a shared look, export a preset in `src/ui/bits.tsx`. Name it `…_BUTTON`, `…_BUTTON_SM`, `…_FIELD` or `…_SELECT`, or use a state helper ending in `Class`. The checker discovers these names in the shared modules. For repeated markup, extract a component. For a shared interaction, extend `src/ui/kit.tsx` and preserve keyboard and focus handling. Add coverage for a new way to pass styles to a control.
3. Use [the base theme](src/index.css), [Pixel Pier](src/pixel/theme.css) and [the type and spacing scales](../../tests/styleScale.ts). Keep text inputs at least 16px on phones. Give the page only width, margins and placement. Move a change to a control's padding, shape, typography or colors into the kit.
4. Use the extension on a real page, add an interactive example under its export name in `src/kit/` and update this guide in the same PR. Check the other callers before requesting review.

The gallery has two examples from `bits.tsx` that illustrate when to choose a preset or a component.

- [References](src/ui/References.tsx) and [Usage](src/ui/ConversationUsage.tsx) both show an icon and a short count or amount that opens details. Use `ICON_LABEL_BUTTON` alongside icon buttons in a toolbar and `COUNT_BUTTON` for a standalone count. Each page keeps its own data, visibility, accessible name and dialog.
- [Question card](src/ui/QuestionCardForm.tsx) and [Ready answers](src/ui/WaitingOptions.tsx) both offer options with an optional line on what each means. Use an `OptionRow` for each, with `text`, `detail` and the `tap` that says what a tap does. Each page keeps the group around them and its name.

## Checks and review

Run these checks from the repository root. They also run in the required `check` job through `pnpm test`.

```sh
pnpm exec vitest run tests/styleBoundaries.test.ts tests/themeBoundaries.test.ts
```

- [Theme boundaries](../../tests/themeBoundaries.test.ts) check literal colors and theme selectors. [Style boundaries](../../tests/styleBoundaries.test.ts) check type, spacing and overrides of presets and components such as `Select` and `MoreMenu`. Keep the [existing exceptions](../../tests/styleExceptions.ts) shrinking.
- When working on the gallery, also run `pnpm exec vitest run tests/uiKitSamples.test.ts` to check that each control has a sample and the app never imports the gallery.
- A `kit` failure gives a file under `packages/web/src`, line and appearance. For example, `<button className="rounded-md bg-white px-2 text-xs">` and `<input className="border px-2 text-base" />` both fail even though their values are on scale. Choose a preset from the table or extend the kit. Plain elements, native checkbox and radio behavior, and layout alone are fine.
- The check looks for appearance classes, inline styles and stylesheet rules on `button`, `input`, `textarea`, `select` and explicit button, textbox and combobox roles. It follows simple local constants, templates and choices. New, changed or repeated appearances fail by comparison with the target branch, per file. There is no `kit` exception list. Locally this comparison needs the merge base with `origin/main`. CI requires the target history.
- **Reviewers** check the choice of control, other elements such as links and badges, styles passed through props, helper functions or imports, and differences that depend on runtime state. Static checks cannot establish that two controls serve the same purpose. Request changes for a duplicate or a page override even if CI passed.
- **Authors** name each reused or extended control, link the example and share [full-page comparisons](AGENTS.md#look) before and after on desktop and phone in light and dark modes. Check long labels, hover, focus, selected and disabled states. Open and dismiss menus and dialogs with the keyboard and check where focus returns.
