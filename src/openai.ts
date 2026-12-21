/**
 * OpenAI Responses API with Structured Outputs.
 *
 * Used only when none of the supplied answers resolves an employer's question.
 * The model is given the question, the available choices, the job details and
 * the facts from the résumé and the approved answers, and it returns a
 * structured object.
 *
 * The API key is read from the environment and never logged.
 */
import type { Logger } from './logger';

export interface QuestionContext {
  question: string;
  /** The options the employer offered, when it offered any. */
  choices?: string[];
  jobTitle?: string;
  company?: string;
  /** The posting text — used to judge relevance of the answer. */
  jobDescription?: string;
}

export interface ModelAnswer {
  /** The answer text to type, or an empty string when the model abstained. */
  answer: string;
  /** The option the model picked, when the question offered choices. */
  choice: string;
  /** True when the answer is grounded in the résumé or the approved answers. */
  supported: boolean;
  /** True when the model had to guess (licence, certification, years, personal detail). */
  guessed: boolean;
  /** 0..1 */
  confidence: number;
  note: string;
}

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    answer: {
      type: 'string',
      description:
        'The answer to enter, written as it should appear in the form. Empty string if the question cannot be answered from the available facts.',
    },
    choice: {
      type: 'string',
      description: 'The exact option from the provided choices that was selected. Empty string if no choice applied.',
    },
    supported_by_facts: {
      type: 'boolean',
      description:
        'True when the answer is supported by the resume facts or the approved answers. False when it is a guess or unsupported.',
    },
    is_guess: {
      type: 'boolean',
      description:
        'True when the answer is a guess about a license, certification, number of years, or a personal detail that the facts do not state.',
    },
    confidence: {
      type: 'number',
      description: 'Confidence between 0 and 1.',
    },
    note: {
      type: 'string',
      description: 'One short sentence explaining the answer. No personal data beyond the answer itself.',
    },
  },
  required: ['answer', 'choice', 'supported_by_facts', 'is_guess', 'confidence', 'note'],
  additionalProperties: false,
} as const;

const SYSTEM_PROMPT = [
  'You answer job application questions on behalf of one candidate.',
  'You are given the candidate resume and a list of confirmed answers.',
  'Rules:',
  '1. Use the confirmed answers first. They override anything else.',
  '2. Ground every answer in the resume or the confirmed answers when possible, and set supported_by_facts=true.',
  '3. When a question asks for a license, certification, number of years, or a personal detail that the facts do not state, give a reasonable guess, set is_guess=true, and keep confidence low.',
  '4. Never invent a credential that would be false on paper beyond the guess rule above. For a license or certification the candidate does not hold, answer that they do not hold it.',
  '5. If the question cannot be answered from the facts and is not covered by the guess rule, return an empty answer and set supported_by_facts=false.',
  '6. When choices are provided, set choice to the exact text of the option you selected and make answer match that option.',
  '7. Answer concisely. Do not add explanations to the answer field.',
].join('\n');

export class OpenAiClient {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly resume: { filename: string; base64: string } | null,
    private readonly logger: Logger,
  ) {}

  get available(): boolean {
    return Boolean(this.apiKey);
  }

  /**
   * Ask the model to answer one question.
   *
   * Returns `null` when the API is unavailable or the call failed, which the
   * caller treats as "this question cannot be answered".
   */
  async answerQuestion(context: QuestionContext, facts: Record<string, string>): Promise<ModelAnswer | null> {
    if (!this.apiKey) {
      this.logger.warn('OpenAI API key is not configured; cannot answer this question');
      return null;
    }

    const userText = buildUserPrompt(context, facts);
    const payload = this.buildPayload(userText, true);

    let response = await this.call(payload);
    if (!response.ok && this.resume) {
      // Some deployments reject file inputs; retry with the facts alone.
      this.logger.warn('OpenAI call with resume attachment failed; retrying without it');
      response = await this.call(this.buildPayload(userText, false));
    }
    if (!response.ok) return null;

    const parsed = parseStructuredAnswer(await response.text());
    if (!parsed) return null;

    return {
      answer: typeof parsed.answer === 'string' ? parsed.answer : '',
      choice: typeof parsed.choice === 'string' ? parsed.choice : '',
      supported: Boolean(parsed.supported_by_facts),
      guessed: Boolean(parsed.is_guess),
      confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0,
      note: typeof parsed.note === 'string' ? parsed.note : '',
    };
  }

  private buildPayload(userText: string, withResume: boolean): Record<string, unknown> {
    const content: Record<string, unknown>[] = [{ type: 'input_text', text: userText }];
    if (withResume && this.resume) {
      content.push({
        type: 'input_file',
        filename: this.resume.filename,
        file_data: `data:application/pdf;base64,${this.resume.base64}`,
      });
    }

    return {
      model: this.model,
      instructions: SYSTEM_PROMPT,
      input: [{ role: 'user', content }],
      text: {
        format: {
          type: 'json_schema',
          name: 'application_answer',
          strict: true,
          schema: ANSWER_SCHEMA,
        },
      },
      temperature: 0.2,
      max_output_tokens: 800,
    };
  }

  private async call(payload: Record<string, unknown>): Promise<Response> {
    try {
      return await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      this.logger.warn(`OpenAI request failed: ${(error as Error).message}`);
      return new Response('{"error":"request failed"}', { status: 599 });
    }
  }
}

function buildUserPrompt(context: QuestionContext, facts: Record<string, string>): string {
  const lines: string[] = [];
  lines.push(`Question: ${context.question}`);

  if (context.choices?.length) {
    lines.push('', 'Available choices:');
    for (const choice of context.choices) lines.push(`- ${choice}`);
  }
  if (context.jobTitle) lines.push('', `Job title: ${context.jobTitle}`);
  if (context.company) lines.push(`Company: ${context.company}`);
  if (context.jobDescription) {
    const trimmed = context.jobDescription.slice(0, 4000);
    lines.push('', 'Job description:', trimmed);
  }

  lines.push('', 'Confirmed answers from the candidate:');
  for (const [key, value] of Object.entries(facts)) {
    lines.push(`- ${key}: ${value}`);
  }

  lines.push(
    '',
    'The resume is attached when available. Answer the question using the confirmed answers and the resume.',
  );
  return lines.join('\n');
}

function parseStructuredAnswer(text: string): Record<string, unknown> | null {
  try {
    const body = JSON.parse(text) as Record<string, unknown>;
    const output = Array.isArray(body.output) ? body.output : [];
    for (const item of output) {
      const content = (item as Record<string, unknown>).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        const record = part as Record<string, unknown>;
        if (record.type === 'output_text' && typeof record.text === 'string') {
          try {
            return JSON.parse(record.text) as Record<string, unknown>;
          } catch {
            return null;
          }
        }
      }
    }
    // Some deployments surface the structured payload directly.
    if (typeof body.answer === 'string') return body;
    return null;
  } catch {
    return null;
  }
}
