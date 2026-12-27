// Which tasks of a call-list contact are shown, and which can be booked.

interface ContactTask {
  openTaskStatus?: string | null;
}

const FINISHED = ['cancelled', 'completed', 'closed'];

const isFinished = (task: ContactTask) => FINISHED.includes(task.openTaskStatus ?? '');

/**
 * Tasks to show on the contact card. A cancelled or finished task leaves the
 * card while another task remains; when none remains, the card is closed and
 * keeps them so it still says what the contact was about.
 */
export function visibleContactTasks<T extends ContactTask>(tasks: T[]): T[] {
  const remaining = tasks.filter(task => !isFinished(task));
  return remaining.length > 0 ? remaining : tasks;
}

/** Tasks a booking may take; the server refuses the whole booking for any other. */
export function bookableContactTasks<T extends ContactTask>(tasks: T[]): T[] {
  return tasks.filter(task => !isFinished(task) && task.openTaskStatus !== 'scheduled');
}

/** The card's main item: the first one whose task is not finished, else the first. */
export function pickPrimaryItem<T extends ContactTask>(items: T[]): T {
  return items.find(item => !isFinished(item)) ?? items[0];
}
