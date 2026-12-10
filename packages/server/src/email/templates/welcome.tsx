import { BrandedEmail } from './BrandedEmail';
import {
  FIRST_TASK_PROMPT,
  firstTaskAgentPrompt,
  type SignupAssistant,
} from '../welcome-first-task';

interface WelcomeProps {
  name?: string | null;
  appUrl: string;
  /** The new personal workspace; its Home shows the same first task. */
  workspaceSlug?: string | null;
  /** The assistant the person signed up from, when an OAuth client sent them. */
  assistant?: SignupAssistant | null;
}

export function WelcomeEmail({ name, appUrl, workspaceSlug, assistant }: WelcomeProps) {
  const trimmedName = name?.trim();
  const greeting = trimmedName ? `Welcome to Lobu, ${trimmedName}` : 'Welcome to Lobu';
  const slug = workspaceSlug ?? null;

  if (assistant) {
    return (
      <BrandedEmail
        preview={`Your first task for Lobu in ${assistant.label}`}
        heading={greeting}
        intro={`Your account is ready to use from ${assistant.label}. Try your first task there and ask: “${FIRST_TASK_PROMPT}”`}
        cta={{
          href: assistant.promptUrl(firstTaskAgentPrompt(slug)),
          label: `Try it in ${assistant.label}`,
        }}
        afterCta={`What it saves lives in your Lobu workspace, so your other assistants can use it too. If ${assistant.label} asks, allow it to use Lobu.`}
        footerNote="If you didn't create this account, you can safely ignore this email."
      />
    );
  }

  const homeUrl = slug ? new URL(`/${encodeURIComponent(slug)}`, appUrl).href : appUrl;
  return (
    <BrandedEmail
      preview="Your first task in Lobu"
      heading={greeting}
      intro={`Your account is ready. Lobu gives the AI assistants you use one shared memory. Start with one task: ask your assistant, “${FIRST_TASK_PROMPT}”`}
      cta={{ href: homeUrl, label: 'Open your first task' }}
      afterCta="Your workspace Home has this task ready to open in ChatGPT, Claude, or the assistant you use."
      footerNote="If you didn't create this account, you can safely ignore this email."
    />
  );
}

export const welcomeSubject = 'Welcome to Lobu';
