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
daily cleanup as a job (`tasks.cleanup`), otherwise a daily timer does it. Without a database setting the tasks are kept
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

A body field the API does not know is ignored (a client may send back what it read).

Limits (400 `invalid_field` naming the field): title 300, description and comment 50000 characters (Unicode code points),
20 statuses and 50 labels per project, 20 assignees and 10 labels per task, 200 refs per bulk call. Subtasks are one level
deep, in the same project. Deleting a task is soft (kept `deletedTaskDays`, default 30, then removed by the cleanup).

## Events

Published on the event bus with the audience `authenticated`, narrowed per event to the accounts that can see the project
(members, groups, `tasks:admin`; everyone with `tasks:use` for a public project). Data: `projectId`, `projectKey`, `ref`,
`taskId`, `actor`, `version`, `fields` (names only, never values).

`task:created`, `task:updated`, `task:moved`, `task:deleted`, `task:commented`, `task:project-changed`.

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

## Other plugins

`service.myWork.register({ source, kinds, list, count })` on the shared service `tasks` adds kinds to **My work**. A provider
that takes longer than 2 seconds (or fails) is named in `unavailable` and the rest still answers.

## Not in this version

Flows steps and trigger for tasks, notifications of mentions and assignments, terminal commands and MCP tools, and the
Console module come in later versions. Attachments, time tracking, sprints and custom fields are not planned here.
