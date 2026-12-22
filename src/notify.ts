/**
 * Telling the candidate that something needs them.
 *
 * A challenge belongs to the candidate: the assistant records the blocker and
 * steps over it, so the candidate has to hear about it. A push notification is
 * how that happens without having to watch the run.
 *
 * The endpoint is a push service of the candidate's choosing. `ntfy` is the
 * simplest one — a topic URL is all it takes, and its phone app subscribes to
 * that topic. Nothing is sent when no endpoint is configured.
 *
 * Only blockers are announced. The candidate asked for no routine
 * notifications, so a listing that is simply skipped is not worth a message.
 */
import type { Logger } from './logger';

export class Notifier {
  constructor(
    private readonly url: string | null,
    private readonly logger: Logger,
  ) {}

  /** Is a push endpoint configured? */
  get enabled(): boolean {
    return Boolean(this.url);
  }

  /**
   * Send one notification.
   *
   * @param title the headline, e.g. "Indeed needs you".
   * @param message what happened, and what to do about it.
   */
  async push(title: string, message: string): Promise<void> {
    if (!this.url) return;

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, message, tags: ['rotating_light'], priority: 4 }),
      });
      if (!response.ok) {
        this.logger.warn(`The push notification was refused (${response.status})`);
        return;
      }
      this.logger.info(`The candidate was notified: ${title}`);
    } catch (error) {
      this.logger.warn(`The push notification could not be sent: ${(error as Error).message}`);
    }
  }

  /**
   * Send one notification with a picture of the page that is asking for the
   * candidate's attention — the challenge itself, so they can see it on their
   * phone.
   *
   * The picture is uploaded to the same endpoint as the message.
   *
   * @param image a PNG of the page.
   */
  async pushWithImage(title: string, message: string, image: Buffer): Promise<void> {
    if (!this.url) return;

    try {
      const response = await fetch(this.url, {
        method: 'PUT',
        headers: { 'Content-Type': 'image/png', 'Title': title, 'Message': message },
        body: new Uint8Array(image),
      });
      if (!response.ok) {
        this.logger.warn(`The challenge picture was refused (${response.status})`);
        return;
      }
      this.logger.info(`The candidate was notified with a picture: ${title}`);
    } catch (error) {
      this.logger.warn(`The challenge picture could not be sent: ${(error as Error).message}`);
    }
  }
}
