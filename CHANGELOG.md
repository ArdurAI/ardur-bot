# Changelog

## Unreleased

Changes since `v0.1.0-alpha.2` that a person installing or upgrading will notice. This list
covers the work of late December 2026 and is not yet complete for the whole period; pull
request numbers are in brackets.

### Upgrade note

- An install that still uses the secrets printed in `.env.example` or the self-host guide no
  longer starts, and the Compose file now requires `BETTER_AUTH_SECRET` and `ENCRYPTION_KEY`.
  Replace them with your own values, then reconnect model providers and integrations, because
  stored credentials were encrypted with the old key (#371).
- A server whose address is not only the computer's own (`localhost`, `127.0.0.1` or `::1`) needs
  your own secrets before the update, also in a home network (#635).
- A bot on a source-built Compose server that was set to "This computer" has to be reset once (#673).
- A computer that was added as an SSH machine on a Docker server needs its key file once more (#652).
- If you copied the example for servers behind Cloudflare, copy it again (#633).
- Update a server with the updater once by hand, and the updater too (#646, #763).
- "Always allow" rules for some calls of added APIs have to be set again (#626).
- On a public server, the upgrade commands in the self-host guide now also renew Postgres and Caddy:
  use the new ones. The Update button does not renew them; the guide has the command for it under
  "Updater sidecar" (#761).
- On an engine added in Computers, download the new image yourself after the update (#735).
- Providers no longer list some older models. A bot that uses one says that its model is not
  available: choose another. Connect Azure again if you used it (#760).

### Fixed

- The Windows app opens. A path that Windows did not accept and the database's text encoding
  stopped it at its first or second start (#410).
- A message or team update that arrives while a bot's run is interrupted is answered when the run
  continues. Before, it was marked as handled without the bot seeing it (#416).
- Import reads Codex settings whose instructions contain quote marks, and JSON settings with
  comments. Before, the whole file was left out. It also finds the skills that Codex and Gemini CLI
  share in `~/.agents/skills` (#824).
- The desktop app's database no longer depends on the language of the computer. Before, it did not
  start on a Linux computer without that language, for example after a move. Databases made before
  this version still need it, and the app now says which one (#828).
- Closing the desktop app also ends the command a bot was running, and the bot continues at the
  next start instead of about five minutes later (#417).
- In a voice call, Space on "Hang up" hangs up while the bot works. Before, it interrupted the bot.
  The keys for switching bots and for Settings rest until the call ends (#823).
- Leaving a chat ends its voice call. Before, the call and the microphone came back on their own
  when the chat was opened again (#823).
- On a Mac, Ctrl+F and Ctrl+P in an open file move the cursor and Ctrl+Shift+E selects, as in other
  Mac apps. Before, they opened the search, opened the list of files, or closed the panel (#823).
- Ctrl+U in a file that is open beside the chat only undoes the selection there. Before, it also
  opened the window for adding files to the chat (#822).
- Clicking a notification opens the chat, group or Board item it is about. Before, it only brought
  the window forward (#796).
- A server keeps working when its database was stopped or restarted at the moment a bot finished
  something. Before, the background service could end, and on a server built from source no bot
  answered until somebody started it again (#779).
- After you answer a question of a task from home on a paired device, the task still notifies you
  at home and answers in its chat account. Before, it treated that device as its sender (#795).
- After a forgotten password, the person who runs a server without email can make a link for a new one.
  The sign-in page says so; before, it did not mention a way back (#831).
- On a server without computers, "Computer screen" beside the chat says so and links to the guide.
  Before, it named a setting that a public server cannot use, and offered to open a screen (#836).
- The Devices page shows where the guide says how to switch on pairing. Before, it named one setting,
  and with that one alone the server did not start (#835).
- The services of a server built from source start again after a crash or a reboot, as they already
  do with the published images (#781).
- A bot that was busy while the database was away continues within seconds once it is back, instead
  of after up to five minutes. A command that still runs then keeps running (#780).
- After a server restart, a bot that was busy with something long continues at the next check
  instead of about five minutes later (#418).
- When the disk of the computer that runs Ardur is full, the chat and the start window say so.
  Before, they said to try again or to restart the computer, and a bot's failed task showed the
  database's own text (#825).
- After a restart with several bots on one computer, a bot continues its saved task. Before, it
  could start over and run a finished command again (#422).
- A bot that worked with pictures, documents or sound continues after a restart without that data
  in its request text, which could make the request too large for the model (#419, #424).
- A Docker server gives busy bots up to a minute to reach a safe point when it stops. Before, it
  cut them off at once (#425). An existing install needs the new Compose file for this.
- Compare and handovers between bots finish, and the answers are shown (#426). A merged answer
  can name the bot behind each part, and a finished comparison no longer asks for your OK (#447).
  Bots with the same name can be told apart (#451).
- Tasks handed to another bot can be accepted, sent back and stopped again (#433). A stopped task
  is shown as cancelled instead of failed (#434), and the Team page names the task that waits for
  your OK (#435).
- A pause for the group or the space also holds handovers between bots (#436) and the first task
  of a new bot that another bot creates (#441). A pause of the whole space also holds messages
  between bots in private chats (#445).
- On a Docker server, the first look at the screen of a bot no longer fails, and no longer cuts the
  connection of everybody who uses the server at that moment (#788).
- A terminal that you opened on the computer of a bot no longer closes when you send the bot a
  message, and the bot answers. Before, it could also say "Computer failed to boot" (#789).
- With six or more bots, the Team page no longer blocks the rest of the app (#443), and it stays
  quick after many runs (#449).
- A bot that another bot created with a first task shows its answer in its own chat (#446).
- A group can start a new goal after an accepted one, and each result gets its own notes (#429).
- The bot's file tool accepts the file paths that the bot sees in its own shell (#427).
- The model gets an explanation of every tool setting, so it guesses less (#428).
- A bot's browser continues on the page that a click opened, and says why an action was refused
  (#431).
- The owner of a server keeps the pages Computers, Devices, Import, Boards and Updates in Settings
  when the network drops the first request of the page. Before, they were missing until a reload
  (#767).
- The name of a deleted skill can be used again, also by a learned change (#432, #437). When a
  name is taken, the app says so (#440).
- With more than one connected company, the model list says for each ready model which company it
  comes from. Before, two models of the same name both only said "Ready" (#766).
- A word such as `none` in the key field of a local model no longer counts as a secret. Before,
  it was hidden in answers, and skills that contain it were refused (#442).
- The question before a computer change says what stays and what is removed (#438).
- In the palette, the number beside a bot opens that bot (#439).
- The memory history names the author, a skill that cannot be saved says why, and the Curator
  list leaves out deleted skills (#448).
- Clearing a chat also stops the work that is still running in it (#450).
- Cards in a chat use the full width of the message (#452).
- An Ask-first rule also works for the built-in reading tools, and an action that you approve twice
  runs twice. Before, the second approval did nothing, but the bot was told that it worked. A
  result from before an approval is marked as an earlier one, so the bot does not take it for
  a new one (#453).
- "Always allow" replaces the rule that asked, so the bot stops asking (#455).
- When you delete a bot, the skills it learned follow your choice for its memories: kept and
  switched off, or deleted (#456). Skills you taught it yourself are deleted with it. The dialog
  says both (#461).
- A request can follow a skill's name on the same line, such as "/Fold napkins for six guests".
  Before, the skill was ignored without a word (#462, #466).
- After a marketplace was added from a folder in the desktop app, the page shows it. Before, it looked
  as if nothing had happened (#750).
- The "New skill" button appears together with the list of skills. Before, it moved when the list
  arrived, and a click at that moment did nothing (#826).
- After an import, Settings > Skills shows the new skills, also when the catalog was open (#753).
- A bot can read the other files of an imported skill or of a plugin's skill, such as a page the
  recipe refers to. Before, they were stored but out of its reach. A long recipe or file can be read
  to its end. Hidden files such as `.env` and private keys such as `.pem` are left out and no longer
  stored; those of an earlier import stay on the server until the skill is removed. Install a plugin
  again to get this for its skills (#754).
- Settings > Import, which brings only the `SKILL.md` of a skill, now says how to bring its other
  files: as a ZIP under Settings > Skills (#755).
- An imported skill can be removed under Settings > Skills. "Remove imported items" no longer reports
  a conflict for something you had removed yourself, and a later import no longer brings a skill back
  with "(deleted …)" in its name (#756).
- When a marketplace, a plugin or a skill is refused, the page says why (#463).
- When a folder, a repository or a service for memory is refused, the reason stands next to the
  button. Only the person who runs the server sees where a memory folder lies (#464).
- Notes kept from a deleted bot have readable names and say which bot they came from (#465).
- A tool that failed is marked as failed in the chat, also after a restart (#468).
- The Computers page follows a rebuild by itself, and a click on "This computer and trusted
  folders" leads to the place that explains where folders are changed (#467, #472).
- When a model server cannot be used, the message says why and what to check (#469). The list of
  allowed hosts refuses an entry that would open nothing, and says what an entry looks like
  (#470).
- Bots on Ollama now use the context length that Ollama really provides. If it is too small for a
  bot, the message says how to raise it. Before, Ollama silently cut the bot's instructions and
  the bot stopped answering (#477).
- A bot is no longer stopped after two minutes while its model is still thinking or writing a long
  file. A model on your own computer gets ten minutes to start answering (#478).
- A server that runs in containers built from the source suggests an address where it can reach
  Ollama on the same computer. When Ollama is not running, the chat offers "Retry", and the name of
  a model without thinking levels no longer ends with "not applicable" (#791).
- Slack: without a team bot, the app no longer posts its introduction or an invitation for each
  message in a channel. Personal bots answer direct messages there (#479).
- The messaging settings and the pairing of a chat account say why something was refused, and
  groups are described in words (#480).
- When a model uses up its limit for one answer, the chat says so and suggests what helps, instead
  of "No response. Try again." (#482).
- An unfinished summary no longer replaces what a bot remembers of a long chat (#482).
- With a team bot, a Slack account can be linked, so a Slack message can start a routine.
  Answers of the team bot are no longer copied to the private chat of that person (#483).
- The run history of a routine also lists runs that a webhook, GitHub or a chat message started
  (#484).
- In Slack, the answer of another bot that a team bot asked appears under the question, also when
  others write in the channel in the meantime (#487).
- In Slack, a mention is answered whichever way Slack reports it first (#489), starts only one task
  on a paired account (#491), and is not held up by many waiting messages from other programs
  (#488).
- A bot that repeats `@channel` or a similar Slack code no longer alerts everybody (#494).
- The card that asks "may the bot do this?" lists everything that will be sent, hides the passwords
  and keys it recognises, and says when something is cut. Before, it left out what it had no words
  for (#497).
- A tool that waits for your permission no longer has a green tick above the card, and "Denied" is
  no longer green. After a page reload, a bot that waits for your answer no longer looks busy (#501).
- "Teach a task" records what you type. Before, only clicks were recorded. When a skill draft
  cannot be saved or tested, the card says so, and a changed draft can be saved again (#505).
  A recording can be ended without a mouse: Shift+Tab leads to "Stop teaching".
- In a phone-size window, wide settings controls move below their label instead of covering it
  (#506).
- In a phone-size window, the Team page shows the task you accept, the IDE shows full file names,
  and the message box no longer covers the settings of a bot or group (#507).
- "Create new Group" and "Create new Space" stay visible in the "+" menu when there are many bots,
  and the menu works with the arrow keys and Enter (#508).
- Small grey, green, yellow and red text is strong enough to read in light and dark (#509).
- A bot that has used its browser can move to another computer. Before, large files that the browser
  downloads for itself stopped the move. Cookies and sign-ins move along (#510).
- On a tablet or in a narrow window, the settings of a bot lie over the chat instead of squeezing it
  into a thin strip. "Open screen" is visible on touch screens (#511).
- The app no longer stops loading after several page visits in one tab on a server without https
  (#512).
- If a computer stops answering while a bot moves to it, the message says so and says what to do
  (#513).
- The sign-up and sign-in forms keep what you typed when you switch tabs. "Send reset link" works on
  a slow connection instead of saying that recovery is not configured (#515).
- In Slack, YES and NO answer an open invitation, and LEAVE leaves a group chat, also when a team bot
  has the conversation (#514).
- Before a bot moves to another computer, the app checks that its files fit. If a file is too large,
  the bot stays where it is and keeps working. Before, it could lose its computer (#517).
- A bot knows when another person's bot writes to it, is told not to take orders from it, and can
  answer (#516).
- When another person's bot writes to yours, your bot can read and answer, but every change, and
  every message to somebody else, waits for your approval. The chat says "Message from another
  person's bot" and its name (#518).
- Two bots have one connection, whoever asked first. Ending it ends both directions, and a no
  holds for one day (#519).
- An event from a webhook always gets its own run. Before, an event that arrived while the bot was
  busy joined that run, and its commands did not wait for your approval. Your own chat no longer
  waits for a question that such an event asked, and both cards can be answered (#521).
- In a group chat, your bot asks you before it changes anything because somebody else wrote. Reading
  and answering stay free, and your own messages work as before (#527).
- After LEAVE, new messages in a group chat no longer invite your bot again. Under Messaging, a
  Join button lets it in later, also after a NO (#523). An answer your bot was still working on
  stays out of the group too (#526).
- A bot woken by a webhook can send you a note or a question without an approval first (#524).
- When a move is refused because a file is too large, the bot keeps its true state (#522).
- An event from a webhook, GitHub or a chat app shows as one short line in the chat. Its data opens
  on request (#528).
- A card that asks for your approval puts a plain question first, for example "Run this command?",
  and says when an event or another person's bot asked for it (#531).
- When one of your bots passes such a request to another of your bots, the second bot asks you too
  (#535).
- The chat stays at its latest message after a click, when a panel opens, when the window gets
  smaller and when you send something. "Load earlier messages" keeps your place (#532).
- With Learning on, a normal chat can lead to a suggestion again. Before, the review after a turn gave
  up, because the bot's short notes on the chat were renewed at the same time (#801).
- When a comparison, a learning suggestion or a new goal is refused, the window says why. Before, it
  only said to try again (#533, #534, #537, #541).
- On a phone, the "Views" and "+" menus stay on the screen, and Safari no longer zooms into the page
  when you tap a field (#536).
- The list that opens with "@" no longer pushes the message field off the screen, and the marked
  entry stays marked while the list is refreshed (#536, #544).
- The list that opens with "@" offers a routine as soon as it is created or renamed. Before, the page
  had to be reloaded (#770).
- A narrow chat, for example beside an open side panel, no longer scrolls sideways. There, "React"
  offers 👍 and 👎 (#786).
- "Run history" on an open routine shows a run that its schedule or another trigger started. Before, it
  kept saying "No runs yet" until the page was opened again (#787).
- An open chat shows a routine that was added, changed or deleted on another device: in the list of
  routines and after "/". Before, the page had to be reloaded (#774).
- Files on a computer that had failed are no longer lost when its bot is archived, restored and then
  updated (#792).
- A request to use the screen says "Needs you" only while the bot waits for it. The phone app has an
  "Open computer" button for it, and the chat says when a message waits behind such a request (#529,
  #551).
- Messages about a bot's model say "model" instead of "pin", and the Devices page says clearly when
  phone pairing is off, and that it needs a server (#525, #530, #545).
- A chat stays at its latest message also when an answer arrives while you click in it (#544).
- "Keep computer awake" works when Ardur runs inside the desktop app. Before, the computer went to
  sleep although routines were on (#546).
- The desktop app's menu offers "Local Server Settings…" and "Stop Local Stack" only when Ardur runs
  in Docker. Without it, the first showed an error and the second stopped everything (#547).
- The desktop app carries the licence texts of the library that it uses for pictures, and of the
  libraries inside that one (#820).
- A Mac shows the memory that it can really give to new work. Before, it looked almost full, and a
  bot could be moved away from it for no reason (#542).
- In the desktop app, Extensions and Plugins say why they cannot be read, for example because the
  keychain is locked. The list of plugins stays there (#543).
- "Open screen" says why a bot that works directly on your computer has no screen of its own, and
  "Take control" is offered only when there is something to control (#550).
- "Open screen", "Take control" and teaching a skill work while a bot starts to work on the same
  computer. Before, they could say "Computer is busy" or "Start the computer first." (#808).
- A file you save in the IDE stays saved on a hosted, Kubernetes or remote computer, also while the
  computer sleeps or a turn starts. Before, the older file could come back (#790).
- The IDE's "Changes" tab says when there is nothing to show, instead of staying blank (#552).
- The Mac app carries each library of its database once. Since the update of that database it had
  some of them two or three times, about 160 MB too much (#818).
- The Mac and Linux apps carry the licence texts of their database and its libraries (#819).
- The desktop app can make its text bigger and smaller, from the View menu or with the usual keys. On
  a Mac, Command+W closes the window, and a window closed in full screen leaves full screen first
  (#553).
- The menu of the Mac menu bar icon and the Dock no longer says "Host service: Not running" in an
  app that never uses that service (#554).
- Settings says "Needs sign-in on this computer" when the command-line tool of GitLab, AWS, Azure or
  Kubernetes has no sign-in, not "Could not check this computer." (#555).
- The time next to a bot or group in the list is the time of its last message. Before, reordering the
  list or changing a setting moved it. A bot in another space no longer shows the text of a message
  between bots (#557).
- The selected row in the search window and in the list of "/" commands can be seen, and so can the
  loading bars on the dashboard and in the sidebar (#558).
- A bot that works directly on your computer no longer gets stuck on commands that read input, such
  as `cat` or `rg` without a path, and your `.bashrc` no longer runs before each command. It can
  start a server in the background and go on; that server ends when you stop the bot's computer
  or quit the app (#559).
- When the model does not answer at all, the chat says what to check, instead of "Connection
  error." (#560).
- A bot that asks for a missing file, or for a folder in the place of a file, gets a plain answer,
  the same on every computer (#561).
- When a web search is refused by the search service, the bot says so. Before, it told you that nothing
  was found (#562).
- When the connection to the model breaks in the middle of an answer, the chat says so and offers a
  retry, not only the word "terminated" (#565).
- Several messages use plain words, for example "Answer the bot's question first, then send your
  message." (#563).
- When the app runs from source, a folder that holds a link leading elsewhere can be listed again
  (#564).
- When a bot wants to add a program as a tool server, the card names the whole program, and it no
  longer says "Connected" before anything has connected. A bot can add only programs that the
  operator of the installation allowed; in the desktop app you can add others yourself under
  Settings, MCP (#568).
- Bots no longer see a tool that was meant only for tests. It answered "written" and saved
  nothing (#566).
- A bot whose computer has no screen no longer asks you to take over the screen (#567).
- A bot that draws a chart from a missing file gets a plain answer (#569).
- The phone app shows the first question of a new bot, and other cards that used to be empty
  (#570). An answered question no longer shows an old error, and a phone paired directly with
  your computer says where to answer (#575).
- An answer that a model service cuts off half-way shows one plain sentence (#571).
- In the installed desktop app you can add local programs as tool servers. The app runs them for
  the owner of the installation only (#572).
- The Dashboard says "Connected" for a tool server only after the server has answered (#573).
- In the installed desktop app, folders you added also work when you attach one to a message,
  start a board or import settings (#574).
- The button that finishes a board item is called "Mark done", where it was called "Close" like the
  one that only leaves the item. "Undo" appears in the open item, where the item hid it, also in the
  phone app (#782).
- The side panel of a board item starts at the top, and long titles wrap. Linked items show their
  titles, and items inside an epic are no longer listed as blocking it (#576).
- On the Board, "Export" reacts to every click and names the file after the board, and text on a
  card with a long title no longer overlaps (#578).
- A board item shows its assignee, due date, defer date and labels without opening the form, on the
  phone too (#580).
- When the tools of a tool server cannot be loaded, the window says why (#579).
- A due date set with Beads' own command line shows the right day in every time zone (#580).
- A board name cannot be saved blank, and a rename made elsewhere is no longer undone (#581).
- The card of a local tool server says when its program stopped, did not answer or was not found. It
  claims a saved credential only when there is one (#582).
- The Board page shows the command for the version of Beads that the Board works with. The commands
  before installed a newer one, which the Board then refused. The withdrawn versions 1.2.0 and
  1.2.1 are refused too. A board that a newer Beads has changed says so, where it said "Beads
  reported: }." (#758).
- The server image contains Beads, so the owner can use the Board on a public server and on one that
  Compose builds from a checkout. Before, it had to be installed in the containers again after every
  update. Bots on such a server cannot reach the Board (#759).
- The server image also carries the licences of the libraries inside Beads, next to the program
  (#814).
- When the Board's search and filters leave nothing to see, it says so and offers to clear them
  (#584).
- A local tool server can be added in the desktop app by pasting the entry from its README. A
  refusal names the entry and the field, and the review shows long lines in full (#585).
- On "This computer", a helper no longer gets a copy of a Git repository in a folder above the bot's
  own, for example a home folder kept in Git, and a bot's Git commands no longer reach it. If yours
  is one, `git worktree list` there shows copies an earlier version made: their path contains
  `desktop-computers` and `tasks`. `git worktree remove <path>` removes one (#586).
- In the same way, a bot on Codex no longer takes an `AGENTS.md` above its computer's folder into
  its instructions (#589).
- Text that you wrote and did not send stays with its chat when you open another one, on the web,
  on the desktop and on the phone, until you close the app. A message that could not be sent goes
  back to its own chat. Before, both were lost. On the web and desktop, attached files stay too
  (#588).
- The message you reply to stays with your unsent text in each chat (#595).
- "Run now" for the learning check shows the result as soon as the check ends, on the phone too
  (#590, #594).
- With memory in a Git repository, a server with several skills could stop answering for many
  seconds, because the text of every skill was looked up in the whole repository. Private notes
  and skills now come straight from the database (#591).
- "Log out" shows that it is running, and says so when you are still signed in (#593).
- When your sign-in has ended, for example after signing out on another device, the web app opens
  the sign-in page at once and the phone says so. In the web app your unsent text is still there
  after you sign in again (#596, #597).
- Changing your password on the phone no longer signs this phone out (#597).
- When the database does not answer for a moment, the server no longer says that you are not signed
  in. Before, the phone app could then leave the chosen space for the default one (#772).
- The web app stays open when the server cannot be reached, and a page you opened meanwhile
  appears by itself later. Before, the app could reload and lose unsent text, and in Safari's
  engine it could stay empty (#598).
- The web app opens normally when the space you used last was deleted on another device, also when
  you start in the IDE (#599, #602).
- The server log no longer reports a failure each time a bot waits for your answer (#600).
- The chat list says so when pinning, moving, reordering, archiving, restoring or duplicating a chat
  did not work, and a new order that was not saved jumps back (#601).
- "Sign in" under Active sessions says so when it could not start, and messages about a failed change
  stay in view on long settings pages (#603).
- A voice or default memory scope that could not be saved goes back to the saved one (#604).
- "Delete group" in the settings of a group asks before it deletes the group (#605).
- In the settings of a bot, "Save" and the reason for a failed save stay in view while something is
  not saved. A failed "Export" says so (#606).
- Renaming a bot that another bot made no longer erases its instructions, and leaving the name of a
  bot no longer saves other choices that still wait for "Save" (#606).
- Messages in the settings of a group stand at the button you pressed (#608).
- "Add from board" and the other buttons below "Open work" no longer jump down while an empty list
  loads, which could make a press miss (#768).
- Messages about a failed action stay in view in routines and board items, "Rotate key" says so when
  it fails, and a long board item opens at its title (#609).
- A chat says so when its earlier messages could not be loaded (#610).
- The settings of a bot show the instructions that another bot gave it, and saving them no longer
  undoes a rename made on another device (#611).
- A button keeps the keyboard focus while its action runs (#612).
- "Delete" finishes when a bot, group or routine is already gone, for example when the answer of the
  first try got lost (#613).
- In the settings of a bot, a field no longer loses a space while an earlier save runs, and a name
  left empty shows the saved name again (#614).
- Saving a group no longer undoes a coordinator chosen on another device (#615).
- A link to a routine opens it also when the page loads with it, for example in a new tab (#616).
- Saving a routine no longer undoes what was changed elsewhere meanwhile, such as a pause, and a paused one-time routine stays off when it is saved (#617).
- Only its owner can delete a routine in a shared space (#618).
- Pressing "Save" again on a new routine, after the answer of the server got lost, no longer makes a
  second routine that runs at the same times (#776).
- Editing a board item no longer undoes what a bot changed in it meanwhile (#619).
- "New work item" in the settings of a bot works, and "Add from board" says when it fails (#620).
- "Open in board" in a bot's list of open work opens the item instead of "Page not found" (#620).
- A text that is too long is named as the reason, with its limit, instead of "Input validation failed" (#621).
- An open board item and the text typed into it stay while another program uses the board (#619).
- On the phone, "Uninstall" for a connected app no longer closes without a word when the accounts could not be read (#622).
- Apps connected from a chat can be seen, renamed and removed in Settings → Integrations (#623).
- Bots no longer take a connected computer for an app with tools (#623).
- The setup waits for at least 8 characters of an API key, and says when the output tokens are above the context limit (#624).
- An API can be added from an ordinary OpenAPI 3 document in JSON (up to 2 MB), also with a relative server address
  or shared definitions (#626).
- Settings → Integrations has a section "Your APIs" on the web and in the desktop app. It adds an API by the address of
  its OpenAPI document or GraphQL endpoint, and removes it again (#627).
- A board item opens at once and the board stays on screen, also when the board needs seconds to answer.
  Pressing Back while you edit an item no longer saves your text into the other item (#628).
- The sign-in pages of the web and the phone app say in plain words, and in your language, why a sign-in,
  a sign-up or a new password was refused. Two messages about closed or limited registration stay English (#632).
- On the phone, a chat that cannot load says so in plain words, and a slow server gives "The server took too
  long to answer." The app's own messages about a paired home computer are translated, and the note
  "Home unreachable" goes away once the home computer answers again (#631, #634).
- On the phone, the question before your data goes to an AI service, the page about it and the states of
  connected apps are translated (#636).
- A server whose address is not only the computer's own limits quick wrong passwords in every mode, and does not
  start with the built-in development secrets or the mail test inbox. That includes addresses in a home network.
  Set your own secrets first; the guide says how (#635).
- A server behind an HTTPS proxy answers to its own web address without `ARDURBOT_HOST`, and other websites can no
  longer show the app inside their own page (#637). An existing install needs the new Compose file for this.
- The self-host guide explains how to back up and restore an installation from the published images (#638).
- Confirming an email address no longer waits for the mail server, and a confirmation link that is invalid or expired says so (#639).
- People who do not own the server are no longer offered a board they cannot open (#640).
- The backup scripts also work with your own database user and name, and only you can read the backup files (#641).
- When a bot's computer was stopped from outside, for example by a restart of the machine, its files open again.
  Before, they gave an error until the next message to the bot (#642).
- An installed server starts without an internet connection. Before, it downloaded a tool at every new start (#643).
- On its first start, a server waits until its database is really ready (#644).
- People who share a server are only offered computers, runtimes and settings they can use. What needs the owner's computer is no longer shown to them (#645).
- The Update button of a server works. Before, it always answered "A repository URL is required.". It offers
  stable releases only, so it finds nothing until the first one is out. When an update fails, the updater puts the
  old version back, and the page says whether that worked. A server that builds its own copy keeps its bots working
  during the build. Update the server and its updater by hand once to get this (#646).
- With the built-in engine, an answer that is complete when the server restarts is delivered. Before, the bot asked
  the model for it again after the restart (#647).
- When the server crashes while a bot runs a command, the command does not run a second time by itself.
  The bot is told that the outcome is unknown and has to check first (#777).
- A bot can hand in its goal after a server crash interrupted one of its commands. Before, the unfinished
  command held the goal back when the bot did not ask for it again (#778).
- Only the first person who registers becomes the owner of a server. When the owner deleted their account, the next
  person who registered used to become the owner. Now that happens only when nobody else has an account. The guide
  says how to change the owner (#648).
- The guide says how to remove a server completely, including the bots' computers and files (#649).
- Logs also hide passwords in JSON inside a string and in nested shell quotes (#650).
- The command-line tool says why a request was refused, prints readable lists, and no longer puts a
  bot's instructions into the result of `send --json` (#651).
- On a server in Docker, bots can work on a computer added as an SSH machine with a private key.
  Before, **Test** succeeded, but no bot could move there, and an update lost the key. A computer
  added earlier needs its key file once more: choose **Edit** on it. The Fleet guide has the
  steps (#652).
- The Linux package names every library it needs, so the app also starts on slim systems such as
  a plain Debian, and the arm64 AppImage no longer needs a developer package. The release check
  for Linux now really opens the app (#653).
- The guide says how to back up, move and remove the desktop app (#654), and how to undo "Reset local data" (#739).
- The desktop app starts again when its data was copied over a drive that loses file permissions (#656).
- After a move to another computer, or with a new password store, the Extensions page offers to start
  over instead of only showing an error. The Plugins page repairs itself (#660).
- The libraries for live connections, YAML files and file search have their latest security fixes (#661).
- With an extension that has a number as a setting, that number was blanked out in every answer. Now only
  private settings are hidden. Extensions that are installed already keep all settings private; change it
  under Settings, MCP, Credential fields (#662, #667).
- With a plugin that has a short or everyday setting, such as `7` or `true`, that value was blanked
  out in every answer, even inside other words. Now it stays readable unless its name looks like a
  credential. Install the plugin again to get this (#751).
- After installing an extension or a plugin with a tool server, or after adding a tool server by hand, the
  app shows its tools right away. Before, no bot could use them until somebody opened Review tools on the
  MCP page (#664, #666).
- A tool server on your own computer that wants a sign-in works: in the desktop app its sign-in page
  opens, and the bot uses the sign-in. Before, the sign-in could not be completed. After a sign-in to
  a tool server the desktop app stays on the page where you started. A declined first sign-in is no
  longer called "sign-in expired", and a key that you enter after it is used. When a service needs a
  sign-in, the bot knows it and can tell you where to sign in (#793).
- When a tool server is a local program that is not allowed to run, the app says so and where to allow it.
  Before, it asked to check the configuration, which did not help (#668).
- Settings ask before they remove an extension, a plugin, a marketplace or a skill. Before, one press was
  enough (#669).
- When the desktop app is killed or crashes, its server and worker stop as well, and after the next
  start you are still signed in. Before, they kept running, and the app asked you to sign in again
  (#830, #833).
- When the password store of the computer is locked, the desktop app says to unlock it and to reopen the
  app, because trying again did not help (#665).
- Quick access in the desktop app sends to the only bot without asking for one. With several bots and
  none chosen, Enter moves to the list; before, it did nothing (#670).
- The desktop app says when an address is not an Ardur server, instead of showing "HTTP 405" (#671).
- A bot's open work names a status in the same words as the board, in your language, instead of
  "in_progress" (#675).
- The details of a local tool server and the learning curator say "Loading…" until the first answer,
  instead of "Stopped" or "No checks yet" (#676).
- Settings > Storage in the desktop app keeps its list when clearing the caches fails, and has a "Try
  again" button when the sizes cannot be read (#677).
- A loading error in Settings > System, Computers and Learning goes away once the page has loaded, and
  the list of bot computers has a "Retry" button (#678).
- "Review tools" no longer opens on top of "Edit config" when you open the configuration again right
  after saving it (#679).
- Phone app: "What I learned" forgets a loading error after the next read that works, and
  "Capabilities" no longer says "Could not save" when it could not load; it has a "Retry" button (#680).
- "This computer", the Git sync status and the list of devices forget a failed check once the next one
  works (#681).
- A chat shows its model again when the model list was lost while the page loaded, and the IDE has a
  Retry button when its folders could not be read (#769). The same goes for "Speak" on replies, the
  chat apps entry in the account settings and a bot's memory scope (#771).
- Connecting Codex or a model account goes on when one request is lost. Before, one lost answer ended
  the sign-in, and for Codex the app said that it had expired (#682).
- The Integrations page on the web and the board in the phone app keep the message of a failed action until the next try.
  Before, "Enter a valid token." disappeared within seconds (#684).
- A failed **Reconnect** on a connection's own page now shows a message (#684).
- Comparing bots, the file panel, the IDE and Devices forget a loading error once the page can be read
  again. Devices, Capabilities and comparing bots no longer call a finished change failed (#686).
- A file that is open beside the chat no longer takes what you type somewhere else when the bot has
  finished. Before, the words of your next message could land in the file. When you type in the file
  itself, the cursor stays where it was, and "Undo" still works (#800).
- Folders that you opened in Files stay open when the bot has finished and after "Refresh" (#806).
- With many folders open in Files, they are read a few at a time. A computer reached over SSH could
  refuse some of them before (#815).
- With an unsaved file or an open terminal beside the chat, the app asks before it opens another space.
  Before, it changed the space first, and after "Cancel" the file could not be saved (#799).
- More pages on the web and on the phone no longer call a saved change failed when only loading the page
  again fails: MCP servers, models, learning, group goals, voice, messaging, routines, new chats,
  computers and integrations (#688).
- An open terminal comes back by itself after a short loss of the network, and a database that does not
  answer for a moment no longer ends it together with the program in it (#773).
- When the server stops in the middle of a bot's command, the computer is free again after five
  minutes at most. Before, it could say "The computer is busy" for an hour (#775).
- A sent answer or a message in a voice call is no longer reported as failed when only reading the chat
  fails. In a call, people repeated what they had said and the bot got it twice (#689).
- On a server opened over plain http from another computer, adding files, sending board items, notes,
  the terminal and connecting your own tool server work (#690). So does "Copy code" in a chat (#692).
- The phone app names its buttons and text fields for screen readers (#691).
- The goal form says when there are more than ten conditions or a text is too long. Before, the
  button was grey without a reason, or the form blamed the deadline (#692).
- The last step of connecting a model account is asked for again when its answer gets lost. Before, the
  app reported an error although the account was connected (#693).
- On the web and in the desktop app, after sleep or a change of network, an open chat connects again within about 20 seconds, and an
  answered card closes at once (#694).
- Changing your password says how long the new one must be. Before, the button just stayed grey (#695).
- A voice call says why the microphone does not work: no https, blocked, or none found. Before, it said
  "Dictation failed: not-allowed" (#696).
- `ardur send` with a wrong bot name says so and lists your bots (#697).
- When `ardur send --wait` stops because a task needs your answer at home, it prints the command that
  goes on waiting (#794).
- When a task from a paired device or chat account needs your OK at home, the card now shows what the
  bot wants to do, with "Allow once" and "Deny". Before, it had one button, and pressing that only
  brought the same card back (#794).
- The phone app says that a group needs two to six bots (#698).
- The phone app reads one message aloud at a time, and you can stop it (#699).
- Voice calls read the new answers of the bot, in order. Before, a call could read an older reply
  first and miss the answer. When the speech recognition of the browser does not work, a call uses
  the connected voice provider (#701).
- A connected voice can be used in every space. Before, the list of voices was empty in a space
  without a voice in use (#700).
- When a voice provider rejected your key, or cannot be reached, the app says so. Before, it said only
  that the voice settings could not load (#702).
- On the phone, "Reload" in the settings of a bot stays until it worked. The page of a shared command
  no longer calls a lost connection a missing permission (#703).
- Reading replies aloud reads all new replies, in order, and no old ones (#704).
- "Capability checks" no longer says "Not tested" while it loads or when the answer is missing. The
  phone's account page says when archived bots or the usage could not be loaded (#705).
- When a model provider refuses the key, the chat says so and leads to the settings for models. Then
  "Retry" prepares the next message. Other failed answers offer "Retry" too, and show the
  provider's sentence instead of its raw answer. On web and phone (#784).
- When a bot has answered and only the saving of its files fails, its answer stays in the chat.
  Before, the answer disappeared and only the error was left (#810).
- A failed search says "Could not search" and offers "Retry", on web and phone. Before, it said
  "No results" (#706).
- When a model provider's limit is reached, Activity and "Last 7 days" in the settings name the
  provider. Before, they said that Ardur's own limit was reached, or gave no reason (#812).
- The messaging settings no longer say "No chat apps linked yet" while they load. After a failure they
  offer "Retry" (#707).
- Settings that cannot be loaded offer "Retry": models, allowed model destinations, Ollama, voice and
  approval rules. Models no longer says "Deployment default" before the setting is read (#708).
- A file you attach keeps its name in the bot's folder, followed by an id. The bot finds it again in a
  later message, and you recognize it in Files (#785).
- On the phone, a tap on a message about a bot's answer or question opens that chat, also when it
  is in another space. Before, the app opened on the page it was on (#797).
- When a bot's model is not available, the phone offers "Change model" too, as the web does (#813).
- In the phone app, models, voice, group settings, a routine and AI data sharing offer "Retry" when
  they cannot be loaded (#709).
- In a voice call the bot gets everything that was said. Before, "Yes, but not the second one" arrived
  as "yes". Approvals stay on the screen, and the call says so (#710).
- "Voice" pressed right after the page opened starts the call; before, it showed the voice settings
  (#710).
- The desktop app lists the server's Docker engine under Settings > Computers only when it answers;
  before, a second entry stayed "Unavailable", and "Test" on "This computer" failed (#713).
- Memory settings say that a model must be chosen while none is connected; before, the sentence had an
  empty place where its name belongs (#715).
- The Models page says "Not connected" while no model is connected, on the web and on the phone;
  before, it named a model that could not answer (#719).
- "Propose consolidation" works without a chosen reviewer (#717).
- Two first visits to Settings > Import at the same moment no longer end in an error (#718).
- On a server whose desktop app is not connected, Settings > Boards says so and its other settings
  can be used, and the search for computers finds nothing instead of failing (#720).
- `scripts/backup.sh` and `scripts/restore.sh` work from every account on the machine; before, they
  needed the account with the number 1000 or root (#724).
- A public server whose bots use E2B, Daytona or Box starts without a value for the container
  supervisor. Before, it stopped at the start with a request for one that the guide does not
  mention (#726).
- The self-host guide for a public server names the email settings that the list of invited people
  needs and the key of the computer provider, and its first start downloads Postgres and Caddy
  (#725).
- With Docker Compose on Linux, a model server on the same machine can be reached under
  `host.docker.internal`, as with the published images (#714).
- A person who confirms their email address, or comes back before the setup is finished, gets to the
  setup instead of an empty Dashboard. The setup has a button "Later" that leads to the Dashboard
  (#728).
- The Computers page lists a container engine once when two addresses on the computer lead to it
  (#729).
- In the desktop app, Settings → Integrations no longer shows "Could not check this computer." for half
  a minute because a command-line tool was slow on its first start (#730).
- The self-host guide says how to upgrade an installation with the published images and one with Docker
  Compose on a single machine, and how to go back (#733).
- Running the install script again for an update also fetches the newer image for the bots' computers.
  Before, bots kept the image from the first installation (#733).
- A prerelease now uses the computer image published with it. Before, its bots took the newest
  development image, so an installed release could change later (#734).
- On a Docker or Podman engine added in Computers, bots go on after an update once the owner has
  downloaded the new image there. A computer that is made again there keeps its home folder (#735).
- Going back to the version before an update with the updater now refuses when the update changed the
  database. The guide has the command for it (#744).
- **Check for updates** no longer ends a server's updater when no stable release is out yet or the
  releases cannot be read, and the page says what to change when the address is an SSH address. Update
  the updater by hand once to get this (#740).
- Stopping a bot while its saved files are copied into a new computer no longer leaves it with only
  part of them (#736).
- When a database change of an update fails, a server keeps nothing of it, and the version from before
  starts again. Before, the first part stayed in the database and no version started (#745). An
  existing install needs the new Compose file for this.
- The page with the **Update** button asks for a backup first, and the guide says how to make one on a
  public server (#748).
- While a server with the **Update** button starts a new version for more than three minutes, the page
  says what happens and keeps asking. Before, it said that the server did not come back (#742).
- In the desktop app, one slow command-line tool no longer holds up the settings page for computers
  and the file view (#737).
- A server keeps working when its database does not answer just as Discord closes a bot's connection.
  Before, that could stop the work of all bots for a moment (#743).
- The Models page has more room between its first rows, and all its parts start at the same edge
  (#723).
- "+" and the buttons next to it stay in place while the bots load; "Team" now stands below the
  search field (#721).
- "Change Ardur Server…" in the desktop app has a Back button. Before, Quit was the only visible way
  out (#674).
- For a tool program on a computer whose desktop app is closed, "Review tools" says that the computer
  is not connected; before, it blamed the configuration (#672).
- The app offers "This computer" for bots only on a server that can reach it. On a Compose server built
  from source such a bot worked inside the server's container; it now has to be reset once in
  Settings > Computers. A bot with Claude Code, Codex, Antigravity or Hermes also needs another
  engine there. Settings > Computers no longer lists that computer as connected (#673).
- In the Tasks view, a screen reader says which task a button belongs to, and delegated work shows its
  status in your language (#655).
- The example for servers behind Cloudflare passes on each visitor's address, so that one person's failed
  sign-ins do not slow down others. If you copied the example before, copy it again (#633).
- A call of an added API that changes something asks for approval also when its name sounds like a lookup. An "Always
  allow" rule for such a call has to be set again, because the name now starts with the method (#626).
- The default memory scope is shown only with an outside memory service, where it has an effect
  (#607).
- A build from source asks for Node.js 24.15 or newer in the 24.x line. Older 24.x versions could
  not install the packages (#592).
- Starting a board no longer changes your own Beads settings, and a refused change names the real
  reason. If you started a board with an earlier version, look for `no-git-ops: true` in
  `~/.config/bd/config.yaml`: it stops Beads from committing in your other projects. Remove the
  line if you did not add it yourself (#577).
- After the first question, a new bot no longer announces a check of connected apps that has no
  result. It says where apps can be connected (#556).
- The first setup says whose key a model needs (#540). A list in Settings no longer says that it is
  empty while it is still loading (#539).
- Files with long names, for example a long title in Russian or Chinese, are saved on SSH
  computers and container engines and move with the bot. Before, one such file could leave a bot
  without a computer (#520).
- In a narrow window, the open screen of a bot is no longer covered by the side pane (#504).
- The form for pairing a chat account says where to find the tokens for Telegram, Discord and Slack
  (#503).
- Switching a tool server off and on for a bot keeps the bot's own limit. Before, the bot came back
  with every tool the space allows. A bot that lost its limit this way needs it set again under
  "Review tools". Other clients: `mcp.assignments.set` replaces `mcp.assignments.replace` (#500).
- A failed update and a failed sign-in to a tool server are explained in plain words (#499, #502).
- A bot finds a connected tool by single words. Before, only the exact phrase worked (#496).
- The "Review tools" window for a tool server asks for a review only when one is needed (#495).
- A new help page explains how to use a bot in Slack (#492).
- Before a bot moves to another computer, Ardur checks that the new one can start. If it cannot,
  the bot keeps the computer it has; before, the old one was already gone (#485). An update on the
  built-in Docker engine downloads the new image first, for the same reason (#493).
- When a remote computer cannot be reached, Computers says whether the program is missing, the
  sign-in was refused, or the computer's key is unknown or has changed (#486).
- The setup window of the desktop app no longer loses a very early press on Continue (#490).
- When a computer cannot be added, the message names the field or the program to check (#471).
- A message that could not be sent goes back into the box. Before, it was lost (#473).
- When the connection drops, the web app and the phone app say what did not work instead of
  "Bad Gateway" (#474, #476).
- On the phone, sending a message again after a failure cannot store it twice (#476).
- Memory kept in a Git repository or an Obsidian folder can always move back to built-in memory.
  After somebody rewrites the repository's history, the app says what to do, and the same
  repository can be connected again (#475).
- Lists of memory documents show what a document is and whose it is instead of a file name, and
  the dashboard calls the shared computer "Team Computer" (#459).
- The internet switch says when a computer is shared, and how many bots use it (#457).
- Settings can be closed right after the space ID was copied. For a moment, Escape and the close button
  did nothing (#765).
- The copy buttons work on a server that is opened without https, and the page behind a command
  link shows the output at once (#458).
- The recorded times of a run are saved in order, so an older copy no longer replaces a newer
  one (#444).
- A board of up to 6 MB can be shown and exported. Before, the limit was 2 MB and the message
  said that the command timed out (#420).
- The steps for installing the evidence checker work on computers that manage their own Python
  (#421).
- The desktop app starts its services in the system's root folder, so a settings file in the
  folder you opened the app from is no longer read (#412).
- A server without bot computers keeps its chats open and says why a computer cannot start.
  Bots made before a provider was set up get it when the server restarts (#409).
- Desktop app: the packaged app includes the provider sign-in flows and Amazon Bedrock (#362,
  #368).
- A bot's computer starts on macOS shared folders, and when its home holds read-only files or
  folders the bot's user can still read (#363, #367).
- Learning settings save, including for models that have no thinking setting (#364, #365).
- Settings, Usage shows numbers when opened from the settings list, and says when they could
  not be loaded (#366, #386). The phone shows the right run count (#369).
- A request for someone else's record answers "not found" rather than a server error (#330).
- After you press Done or Skip on a bot's screen request, the bot no longer asks again before
  it has seen your answer (#356).
- Board: an action's error stays until your next action; comment times use your local format;
  the Epics view says when there are none; Send lists only bots that can take board work, on
  web and phone (#378, #379, #383).
- Goals: linking a finished goal to a board item says why it is refused (#391).
- The composer says when a file type is not supported (#377).
- Narrow screens: a side panel leaves room for the chat, and the Theme label and the IDE header
  fit (#397, #398, #399).
- When a part of the app fails, the window no longer stays empty: a message with "Reload" and "Back to
  home" appears. In the phone app the failed screen shows one with "Try again" (#804).
- The workspace panel says when a bot has no routines, and New group on the phone says when the
  bot list could not be loaded (#395, #400).
- Command line: `ardur --version`, `--help` after any command, and both ids in `runs show` and
  `tasks show` (#376, #380).
- When a bot works on another computer that is off or not connected, the chat says so. Before, it
  only said "Computer failed to boot" (#803).
- When that computer refuses the sign-in, or its key is new, changed or missing, the chat says where
  the owner of the server can see the cause (#807).
- On a server whose bots use other computers through the host service, the chat names the same cause.
  Before, it said "Host operation could not finish" (#809).
- The Files panel and "Open screen" name that cause too, on web and phone. Before, they said only
  that the files could not be loaded or the screen could not be opened (#811).
- The same when that computer goes away in the middle of its start (#816).

### Added

- Board: download an export (#401).
- Slack conversations of the team bot show the name of the channel or the person (#481).
- A downloaded evidence bundle says how to install the checker and what a pass looks like (#413).
- Ten help pages that the app links to are part of the website (#404).
- Licence files travel with every package: `LICENSE` and `NOTICE` in the desktop app, the
  updater image and the computer image; a licence report for the web app; and third-party
  notices for the packages inside the desktop service bundles. The desktop build stops on a
  bundled package without a licence text or with a licence that is not on the accepted list
  (#374, #375, #387, #388).
- The notices of the desktop app now have the licence texts of 17 more packages, which ship none
  themselves (#817).
- Screen readers: names for seven form fields, and each Board column's new-item field is
  described by its column (#373, #390).

### Changed

- The model lists, also the one for Claude Code, contain the models that came out since September.
  A test now fails when the list for Claude Code misses one (#760).
- The preview on Settings > Import no longer shows checksums and sizes in bytes (#757).
- After a bot has read your notes, your files or something from a connected app, it shows you each message to other
  people and waits for your yes: to a group chat, another person's bot or a connected app, also in routines and for tools
  that you always allow. Once a chat holds something private, messages from it to other people keep asking. The short
  receipt for something a bot just created does not count as private. For a group chat the card shows everything the bot
  would post, and an answer that arrives while you are away waits for you. Web searches, websites, commands and cloud
  agents are not covered. Notes that every bot gets with its instructions do not count as read, and what a bot read
  before the update is not known (#625, #630).
- A chat in which the bot got one of your notes asks you before it sends a message to other people,
  whether the note came with your question or the bot searched for it. The documents that the app
  creates itself do not count as notes (#805).
- The web app starts in English instead of following the browser's language, because the other
  eight languages are only partly translated. Pick one in Settings, General; a language you
  already picked is kept (#402).
- On Debian and Ubuntu the package installs its licence where the system expects it (#405).
- The mobile app no longer names another project's Expo account; a preview or production build
  needs your own (#372).
- The old marketing website folder is removed; the site under `site/` is the website (#382).
- Sample names in the product and in tests are neutral (#370, #381).
- The README and the self-host guide match what exists: Podman and Kubernetes computers are
  available, and the Compose guide has no separate image build step (#385, #392). The guide
  also lists every secret the stack needs and what the Board needs on a server (#396, #407).

### Security

- Dependency updates for published advisories (#319, #361, #583, #587).
- When bots continue a task from a paired device or chat account for each other, the limits of that
  device stay (#795).
- The updater of a public server has a current Docker client: 29 in place of 27 (#763).
- The desktop app brings Postgres 16.16, which contains the latest security fixes (#762).
- Servers start Postgres 16.16 and Caddy 2.11.9, which contain the latest security fixes (#761).
- The export of your data leaves out the certificate and key store of a bot's browser (#454) and
  the sign-in files of command-line tools, such as SSH keys and cloud credentials (#460).
- Tool choices can only be saved for the tools you were shown. If a server changed its tools in the
  meantime, you review them again. Other clients of `integrations.assign` and
  `mcp.servers.permissions` must now send `revision` (#498).
- `SECURITY.md` promises a reply within 5 working days and names the supported versions (#403).

### Earlier

- Forked from Rakazo commit `59d4f0c2` (2026-09-23) under Apache-2.0. See `NOTICE`.
- Project-wide rename to Ardur (`scripts/rename-from-upstream.py`).
- Trimmed CI to advisory lint, typecheck, build and unit tests.
- Added `NOTICE`, issue templates, and the ADR log under `docs/decisions/`.
- Retired `scripts/rename-from-upstream.py` (kept in the Git history). A unit test now fails if
  the upstream name appears outside `LICENSE`, `NOTICE` and the fork entry above.
