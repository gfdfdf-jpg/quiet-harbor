# Working alongside an unfinished task

Several tasks may be unfinished in the same worktree. A dirty working tree does
not require a separate worktree, and separate files need no question.

## Separate files start automatically

`next-step` names the unfinished tasks and prints an `enter-task-mode` command
without confirmation flags. When the files of the new task are known from its
saved plan or its queue scope, the command already contains them. Otherwise
replace `<task-owned-file>` and repeat `--planned-changed-file` for every file
the task will change.

Garda compares these files with what every unfinished task planned or
classified. A modified file that no task claims counts as work of an unfinished
task when it changed after that task had entered. A folder stands for every file
below it. Renamed files count under both names, and Windows paths are compared
without regard to case. A file that was modified before any of these tasks
entered is treated as it is for a single task.

The entry event lists the unfinished tasks and says that the start was automatic
because the files are separate. It is never recorded as an operator approval and
grants nothing: later gates compare the files again. Changes of the other tasks
stay out of the new task's scope.

## The other task goes on

A file that was already modified when a task started stays outside the task, and
its later changes do not stop it. The change belongs to another task when

- an unfinished task with valid evidence planned or classified the file, or
- a finished task left the file exactly like this. It does not matter whether
  that state is committed, and a deleted or renamed file counts as well.

`classify-change` prints these files as `LeftToOtherTasks` and records them in
the preflight. They never enter the scope, the reviews or the commit of this
task. The same holds for a change that no task accounts for. The gate that
notices it prints one line for the user:

```text
TellUser: "notes.md" changed again; it does not belong to this task and is left alone.
```

Classification and compile also print the `classify-change` command that takes
the file in, for an agent that changed it for the task itself. Only a changed
file of Garda's protected control plane still stops the task.

## Resuming

Resuming an unfinished task follows the same rules. A task that entered without
naming files is asked to enter again with the printed list of its own files.

## Both tasks need the same file

`next-step` names the file and the task that holds it, and prints the command to
continue with that task first. Only one of the two tasks gets this answer; the
other one goes on: the task that declared the file at entry, otherwise the one
that claimed it first. This is decided for every file on its own. A task that grew into the file of another one can also enter
again with only the files it planned.

Working on such a file at the same time is possible only after the operator
confirms it, and only while the unfinished task changed the file without
planning it. A file that both tasks planned is never shared: leave it out of
one plan.

## Operator confirmation

For shared files, use the confirmation command supplied by `next-step`:
add one `--allow-active-task <id>` for every reported owner, provide
`--operator-confirmed yes` and the current confirmation timestamp through
`--operator-confirmed-at-utc`, and declare the new task's files with repeated
`--planned-changed-file` arguments. Do not claim operator confirmation before
it has been given.

An approval covers exactly the files that were shared with the named tasks at
that moment. Every other file follows the rules above, and a file an unfinished
task planned is never covered. Later entries keep the record, also when a third
task starts meanwhile, until the task that shares the file enters again.

The task-mode event records the approval and binds it to the receiving task's
artifact and the approved owners' task-mode artifacts. Subsequent gates reuse
that approval. After a new or restarted owner or a changed receiving artifact it
no longer counts, and shared files need confirmation again. Missing or invalid owner evidence cannot
be approved through this flow.

The receiving task's planned files must not overlap an unfinished owner's
planned scope. This includes containing directories and alternate paths to the
same file. Confirmation does not grant shared ownership of those files.

Re-entering the same task, for example through `restart-coherent-cycle` after a
review fix added files, keeps the operator's confirmation while every current
owner was approved and its task-mode artifact is unchanged. The new scope is
checked again and must still not overlap any owner's planned files. Explicitly supplied confirmation
flags are always validated. Task-mode re-entry automatically preserves its original dirty-workspace baseline, even
without `--upgrade-existing-task-mode`, when writing a different artifact path,
or after every previously approved owner has completed. Later unrelated changes
cannot become accepted baseline state through re-entry.

Existing changes outside the new task's scope remain protected by the captured
dirty-workspace baseline. The approval does not complete, reset, or discard the
unfinished tasks, and does not skip their validation or review gates.

Consent reuse is limited to receivers in `IN_PROGRESS` or `IN_REVIEW` with no ending lifecycle event after their last entry. An explicit `--allow-active-task` list always requires fresh confirmation. Widening scope to include a preserved dirty-baseline file that the receiver did not previously own also requires fresh confirmation.
