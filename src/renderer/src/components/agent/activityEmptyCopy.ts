/**
 * Words for the Activity tab when there is nothing to show yet. Pure, so the
 * "which sentence" decision is unit-tested (test/activityEmptyCopy.test.mts).
 *
 * The old copy had two cases for a stopped agent: tasks open, or "No tasks yet".
 * An agent that had FINISHED its list (2/2 done) fell into the second and was told
 * to "add a first task", next to a line that read "2/2 tasks done".
 */
export interface ActivityEmptyCopy {
  title: string
  body: string
  /** Label of the button that puts the caret in the task box (no open task). */
  addLabel: string
}

export function activityEmptyCopy(o: { running: boolean; remaining: number; total: number }): ActivityEmptyCopy {
  if (o.running) {
    return { title: 'Waiting for output…', body: 'This agent is running. What it does shows up here as it works.', addLabel: 'Add a task' }
  }
  if (o.remaining > 0) {
    return {
      title: 'This agent is stopped',
      body: 'Press Start and it works through its task list on its own, beginning with the first open task.',
      addLabel: 'Add a task'
    }
  }
  if (o.total > 0) {
    return {
      title: 'All tasks done',
      body: 'This agent finished its list. Add another task below, then press Start.',
      addLabel: 'Add another task'
    }
  }
  return {
    title: 'No tasks yet',
    body: 'Add a task below, then press Start. The agent works through its tasks on its own.',
    addLabel: 'Add a first task'
  }
}
