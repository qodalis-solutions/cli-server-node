# @qodalis/cli-server-plugin-tasks

Tasks for the Qodalis CLI server: projects with a board, a workflow of statuses, labels, members and roles, and tasks with
a readable reference (`RB-42`), assignees, priority, dates, subtasks, comments with mentions, an activity log and
watchers. Plugins add their own kinds to a person's **My work** list (for example flows, for approvals). HTTP API at
`/api/v1/qcli/tasks`; the Console page comes with the Console module (not part of this package).

## Install

```ts
import { createCliServer } from '@qodalis/cli-server-node';
import { CliTasksBuilder } from '@qodalis/cli-server-plugin-tasks';

const { mountPlugin } = createCliServer({ /* ... */ });
mountPlugin(new CliTasksBuilder().useDatabase(databasesPlugin, 'main').build());
```

Or as a plugin entry: `builder.addPlugin(tasksEntry, { database: 'main' })`. The plugin **needs the users plugin** (who
is who, groups, names for assignees and mentions) and the databases plugin; add the jobs plugin before it to run the
daily cleanup (`tasks.cleanup`) and the due reminders (`tasks.reminders`) as jobs, otherwise a daily timer does the cleanup and
there are **no due reminders** (see Notifications). Without a database setting the tasks are kept
in memory and lost on a restart (an attention notice says so).

## Permissions

| Permission | What it allows |
|---|---|
| `tasks:use` | Use the plugin: see public projects (as a viewer), create projects (setting `allowProjectCreation`), be added to projects |
| `tasks:admin` | Admin in every project, delete a project, see every project; implies `tasks:use` |

Inside a project a person is `viewer` (read), `member` (create and change tasks, comment, move, watch) or `admin` (project,
members, statuses, labels, delete tasks, delete others' comments). A role comes from the person or from a group of theirs;
the best one counts. A public project is `viewer` for every `tasks:use` holder.

A project, task or comment the caller may not see answers **404 `not_found`**, the same body and the same reads as one that
does not exist. An account with neither permission gets 403 on every route. Too low a role is 403 `forbidden`.

One exception, while project keys are unique across the server: creating a project with a key that is taken answers 409
`key_taken` whether or not the caller can see that project. So an account that may create projects can tell that a key
exists (and nothing else about the project); with `allowProjectCreation: admins` only `tasks:admin`, who sees every project
anyway, can ask.

## Routes

All under `/api/v1/qcli/tasks`. Lists are `{ items, total }` with `page`/`size` (default 20, at most 100).

| Route | Needs | What |
|---|---|---|
| `GET/POST /projects`, `GET/PUT /projects/{key}` | use / viewer / admin | List (`?archived=true\|false\|all`), create, read, change (`expectedVersion`) |
| `DELETE /projects/{key}?confirm={key}` | `tasks:admin` | Delete a project with its tasks |
| `POST /projects/{key}/archive`, `/unarchive` | admin | An archived project refuses writes (409 `project_archived`) |
| `GET/PUT /projects/{key}/members` | viewer / admin | Members (users or groups) with roles |
| `GET/POST /projects/{key}/statuses`, `PUT .../statuses/{id}`, `PUT .../statuses/order`, `DELETE .../statuses/{id}?moveTo=` | viewer / admin | Workflow: each status is `todo`, `active` or `done`; at least one `todo` and one `done` stay |
| `GET/POST /projects/{key}/labels`, `PUT/DELETE .../labels/{id}` | viewer / admin | Labels |
| `GET /projects/{key}/board`, `GET .../board/{statusId}` | viewer | First 50 tasks per status by rank with totals; the pages of one status |
| `GET /tasks` | viewer | Filters `project`, `status`, `category`, `assignee` (`me`), `reporter`, `label`, `priority`, `due`, `parent`, `q`, `sort`, `page`, `size` |
| `POST /tasks`, `GET/PUT /tasks/{ref}`, `DELETE /tasks/{ref}?expectedVersion=` | member / viewer / member / admin | A task by `KEY-n` or id; writes carry `expectedVersion` (409 `conflict` with the current task) |
| `POST /tasks/{ref}/move` | member | `statusId` with `before` / `after` neighbours (the rank is planned inside the write; a tie renumbers the column once); no version needed; a status deleted meanwhile is 409 `conflict` |
| `POST /tasks/bulk` | member, per task | Up to 200 refs; each is checked on its own and answered in `results` |
| `GET/POST /tasks/{ref}/comments`, `PUT/DELETE .../comments/{id}` | viewer / member | Comments; `@name` mentions are checked when they are added (a mention already in the text stays valid when that person later loses access) |
| `GET /tasks/{ref}/activity` | viewer | One row per field change (who, when, field, from, to) |
| `PUT/DELETE /tasks/{ref}/watch` | viewer | Watching (the reporter and assignees watch automatically) |
| `GET /my-work`, `GET /people` | use | The caller's work (`assigned`, `due`, `mentioned`, `watching` and kinds other plugins add); people for pickers |
| `GET /my-work/count` | use | Counts only, for a menu badge: `{ total, totals, unavailable }`; `total` is what is waiting on the person (assigned, mentioned and every kind of the providers; `due` is part of `assigned`, `watching` is for information); cached 10 seconds per person, dropped by any task write and by the person's own reading of mentions |
| `POST /my-work/mentions/read` | use | `{ ids: ["RB-42", ...] }` (task refs or ids; a task the caller cannot see is skipped), `{ "all": true }` or `{ "ids": "all" }`; answers `{ marked, mentioned }`; opening a task (`GET /tasks/{ref}`) reads its mentions too |

A body field the API does not know is ignored (a client may send back what it read). `PUT /tasks/{ref}` also takes `addAssignees`, `removeAssignees`, `addLabels` and `removeLabels` (people and labels by id or name; the final lists are worked out from the task as it is, a full `assignees` or `labels` in the same body wins), and `GET /tasks` takes `category=open` (every status that is not `done`).

Limits (400 `invalid_field` naming the field): title 300, description and comment 50000 characters (Unicode code points),
20 statuses and 50 labels per project, 20 assignees and 10 labels per task, 200 refs per bulk call. Subtasks are one level
deep, in the same project. Deleting a task is soft (kept `deletedTaskDays`, default 30, then removed by the cleanup).

## Events

Published on the event bus with the audience `authenticated`, narrowed per event to the accounts that can see the project
(members, groups, `tasks:admin`; everyone with `tasks:use` for a public project). Data: `projectId`, `projectKey`, `ref`,
`taskId`, `actor`, `version`, `fields` (names only, never values).

`task:created`, `task:updated`, `task:moved`, `task:deleted`, `task:commented`, `task:project-changed`, and `task:mentions-read` (to the person who read their mentions only: `actor`, `marked`; the Console refreshes its badge on it).

Every change of a task's status is a move: the move route, a `PUT` with `statusId`, a bulk change and a status deleted with
`moveTo` each publish `task:moved` (for the delete, one per task) with `fromStatusId`, `toStatusId`, `fromCategory` and
`toCategory`, and raise the task's `version`. Other fields changed in the same `PUT` are a `task:updated`. Changing the
category of a status sets or clears `completedAt` of its tasks and raises their versions, and publishes only
`task:project-changed`.

## Cache

Boards and lists are cached through the server cache for 10 seconds under the tag `tasks:project:<id>` (cross-project lists
under `tasks:lists`) and dropped by the plugin's own writes and by the `task:*` events. The user directory (names, groups,
permissions) is read through the server cache too: 30 seconds in the memory of each copy, dropped on the users plugin's
`user:*` and `group:*` events, so a bulk of 200 tasks or a page of a list reads it once.

## Settings

| Key | Default | What it does |
|---|---|---|
| `database` | empty | A database of the databases plugin (tables `QcliTasksProjects`, `Members`, `Statuses`, `Labels`, `Tasks` (with `DeletedAt`), `Assignees`, `TaskLabels`, `Comments`, `Activity`, `Watchers` and `Mentions` (`Id`, `TaskId`, `CommentId`, `UserId`, `ById`, `At`, `ReadAt`, behind the `mentioned` kind of My work); migration source `qcli-tasks`); empty: in memory |
| `allowProjectCreation` | `everyone` | `everyone` (every `tasks:use` holder) or `admins` (only `tasks:admin`) |
| `deletedTaskDays` | 30 | Days a deleted task is kept before the cleanup removes it |
| `defaultStatuses` | six: Backlog, To do, In progress, Review, Done, Cancelled | The workflow of a new project (JSON list of `{ name, category, color? }`) |
| `notifyAssigned`, `notifyMentioned`, `notifyComments`, `notifyStatus`, `notifyDue`, `notifyOverdue` | all on | Whether each kind of notification is sent (see Notifications) |

## Notifications

Sent through the server's notifications service (the Console's bell) to the person named, with a link to the task
(`/x/tasks?task=RB-42`); each situation is its own notification (its key is the kind, the task, the person and what happened: the
task's version, the comment, the due day), so telling the same thing twice changes nothing.

| Kind (`kind`) | Who is told | When |
|---|---|---|
| `tasks.assigned` | The people newly assigned | A task is created with assignees, or an update/bulk/command adds some |
| `tasks.mentioned` | The people newly mentioned | A description or comment that names `@them` (editing keeps the mentions already there quiet); the mention is also unread in My work until they open the task or read it |
| `tasks.comment` | The assignees and watchers of the task | A comment is added (not to its author, not to someone it mentions: they get `tasks.mentioned`) |
| `tasks.status` | The watchers of the task | Its status changes (move route, `PUT`, bulk, `todo done`) |
| `tasks.due` | The assignees of an open task | Its due time falls on tomorrow (server's time zone), from the daily job |
| `tasks.overdue` | The assignees of an open task | Its due time passed in the last 7 days, once per task and due day, from the daily job |

Rules: never for the person's own action; never to someone who cannot see the project **when it is sent** (the access is read
again at that moment; a person who lost access gets nothing further); one notification per person per write (the first kind of
the table names them); a notification of a task that is done, whose due date changed or that was deleted is withdrawn.
Texts are in English: the server's notifications carry no translations. The server's notifications have no per-person
preferences either, so each kind is switched on or off for everyone with the settings `notifyAssigned`, `notifyMentioned`,
`notifyComments`, `notifyStatus`, `notifyDue`, `notifyOverdue`.

**The daily reminders need the jobs plugin.** One job, `tasks.reminders`, runs every day at 08:00 in the time zone of the
server process (cron `0 8 * * *`; the jobs plugin lists it and can change its schedule or zone); the days are that zone's
calendar days. A due date typed without a time (`2026-12-28`, `tomorrow`) is stored as midnight UTC, so for a server west of
UTC it is the evening before locally: give a time with a zone when the hour matters. Without the jobs plugin there are no due
or overdue reminders (the other kinds are not affected). Nobody is told when the server has no notifications service or no
users plugin.

## Terminal: `todo`

The plugin registers the command tree `todo`, so `server exec`, scripts and agents use the same verbs as the routes (every command
goes through the same service methods, so permissions and project roles are the routes'; an account with neither `tasks:use`
nor `tasks:admin` is refused with `requires tasks:use`, a project it cannot see is `not found`). Every command takes `--json`
(the answer of the matching route); without it the output is v2 (tables, key-values).

| Command | Does | Route it matches |
|---|---|---|
| `todo ls` | My open tasks, soonest due first. `--project KEY` (`-p`), `--all` (every task of the projects you see, not only yours and the open ones), `--status NAME`, `--label NAME` (`-l`), `--assignee @user` (`-a`; `me`), `--priority`, `--pending` (not done), `--completed`, `--overdue`, a text or a ref, `--sort`, `--page`, `--size` | `GET /tasks` |
| `todo add "title"` | `-p KEY` (default: your only project), `-a @user` (repeat or comma), `-l label`, `--due DATE`, `--priority`, `--status`, `--description`, `--parent` | `POST /tasks` |
| `todo edit <ref> ["title"]` | `--due DATE\|none`, `--priority`, `--status`, `--description`, `-l +x -y` and `-a +@u -@u` (+ adds, - removes, none adds) | `PUT /tasks/{ref}` |
| `todo done <ref>` | Moves to the project's first `done` status | `POST /tasks/{ref}/move` |
| `todo toggle <ref>` | Done to the first `todo` status, anything else to the first `done` status | `POST /tasks/{ref}/move` |
| `todo rm <ref> --yes` | Deletes (project role admin) | `DELETE /tasks/{ref}` |
| `todo show <ref>` | The task, its description and its first 20 comments | `GET /tasks/{ref}`, `.../comments` |
| `todo move <ref> <status>` | A status of the project by name (`in-progress`, `"In progress"`) or id | `POST /tasks/{ref}/move` |
| `todo assign <ref> @user ...` | Adds people (`--only`: they become the only assignees) | `PUT /tasks/{ref}` |
| `todo comment <ref> "text"` | A comment; `@name` mentions | `POST /tasks/{ref}/comments` |
| `todo board [KEY]` | A table per status (the first 50 tasks); without a key, your only project | `GET /projects/{key}/board` |
| `todo projects` | Key, name, your role, open and all tasks | `GET /projects` |

Refs are written in any case (`rb-42`) or as the id. Dates: an ISO date or time (`2026-12-30`, `2026-12-30T08:15Z`), `today`,
`tomorrow`, `yesterday`, a weekday (`fri`, `friday`: the next one after today, so on a Friday it is in 7 days), `+3d`, `-1d`,
`+2w`; `none` clears (`edit`). A day without a time is the day of the server's time zone, stored as midnight UTC. `edit`, `add` and `assign` read the
raw command line (a repeated flag, signed values and a title starting with a dash survive); a caller that sends only structured
`args` and `positionals` is understood too. The commands write on the version they read (and read again when someone wrote in between);
the routes keep `expectedVersion`.

The web terminal's own `todo` plugin keeps the bare name `todo` (a local command wins over a server's); this server's commands are
`<server-name>:todo ...` and `server exec ... todo ...` until the plugin's server mode (web-cli#246) calls them.

## MCP tools

With the server's MCP endpoint on (`mcp: true`): `tasks_my_work`, `tasks_list`, `tasks_get`, `tasks_create`, `tasks_update`,
`tasks_move`, `tasks_comment`, `tasks_projects`. The same service, the same permissions and project roles (a tool never sees
a project the caller cannot); a refusal is an error result with the route's body (`{ error: "forbidden", ... }`). The
four reads are annotated `readOnlyHint: true`; the four writes are not, so the server's read-only switch (`mcp: { readOnly: true }`,
`QCLI_READ_ONLY`) hides and refuses them. Schemas carry the limits (title 300, description and comment 50000, 20 assignees, 10
labels, page size 1-100). People, labels and the status are written by name; `tasks_update` takes `expectedVersion` to fail with a
conflict when someone changed the task meanwhile, and `tasks_move` takes `before` / `after` for a place in the column.
`tasks_projects` lists each project's statuses and labels, the names a write takes.

## Other plugins

`service.myWork.register({ source, kinds, list, count })` on the shared service `tasks` (`context.services.get('tasks')`, or
`builder.pluginServices` of the server) adds kinds to **My work** and to its count. A provider that takes longer than 2 seconds
(or fails) is named in `unavailable` and the rest still answers.

## Not in this version

Flows steps and trigger for tasks, per-person notification preferences (the server has none yet), translated notification texts, and the
Console module come in later versions. Attachments, time tracking, sprints and custom fields are not planned here.
