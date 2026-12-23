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

/**
 * Header values have to be plain ASCII.
 *
 * A job title can carry an em dash or a curly quote, and the push service
 * rejects a header that is not a byte string. The punctuation is flattened
 * rather than dropped, so the line still reads properly.
 */
function asciiOnly(value: string): string {
  return value
    .replace(/[—–]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7E\n]/g, '');
}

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
   * @param url an address the notification should open, when there is one.
   */
  async push(title: string, message: string, url?: string): Promise<void> {
    if (!this.url) return;

    const body: Record<string, unknown> = {
      topic: this.topic(),
      title: asciiOnly(title),
      message: asciiOnly(message),
      tags: ['rotating_light'],
      priority: 4,
    };

    if (url) {
      // The address goes in as a button and as the notification's own click
      // action. A link written in the message text is only tappable when the
      // phone app has its message formatting switched on, and these two need
      // no setting at all.
      body.click = url;
      body.actions = [
        {
          action: 'view',
          label: 'Open the challenge',
          url,
        },
      ];
    }

    try {
      const response = await fetch(this.publishUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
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
   * The address a message is published to.
   *
   * The push service only reads a JSON body when it is posted to the root of
   * the server with the topic named inside it. Posting JSON to the topic's own
   * address stores the raw JSON as the message, which is what stops the phone
   * from showing a tappable link.
   */
  private publishUrl(): string {
    const url = new URL(this.url as string);
    return `${url.protocol}//${url.host}/`;
  }

  /** The topic the messages belong to. */
  private topic(): string {
    const url = new URL(this.url as string);
    return url.pathname.replace(/^\/+/, '').split('/')[0];
  }

  /**
   * Send one notification with a picture of the page that is asking for the
   * candidate's attention — the challenge itself, so they can see it on their
   * phone.
   *
   * The picture is uploaded to the same endpoint as the message.
   *
   * @param image a PNG of the page.
   * @param url an address the notification should open, when there is one.
   */
  async pushWithImage(title: string, message: string, image: Buffer, url?: string): Promise<void> {
    if (!this.url) return;

    const headers: Record<string, string> = {
      'Content-Type': 'image/png',
      Filename: 'challenge.png',
      Title: asciiOnly(title),
      Message: asciiOnly(message),
    };

    if (url) {
      // The same button and click action as a plain notification, so the
      // address is tappable without any setting in the phone app.
      headers.Click = url;
      headers.Actions = JSON.stringify([
        {
          action: 'view',
          label: 'Open the listing',
          url,
        },
      ]);
    }

    try {
      const response = await fetch(this.url, {
        method: 'PUT',
        headers,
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
