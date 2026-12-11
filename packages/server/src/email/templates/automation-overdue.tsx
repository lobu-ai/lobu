import { BrandedEmail } from './BrandedEmail';

export interface OverdueAutomation {
  name: string;
  hoursOverdue: number;
}

interface AutomationOverdueProps {
  workspaceName: string;
  automations: OverdueAutomation[];
  /** Absolute link to the longest-overdue Automation; none without a public origin. */
  url?: string;
}

function describe(automation: OverdueAutomation): string {
  return `“${automation.name}” (due ${automation.hoursOverdue}h ago)`;
}

export function automationOverdueSubject(automations: OverdueAutomation[]): string {
  return automations.length === 1
    ? `Your Lobu Automation “${automations[0].name}” has not run`
    : `${automations.length} of your Lobu Automations have not run`;
}

/**
 * Sent to the person whose assistant runs these Automations when it stops
 * claiming them: their assistant reads Lobu's in-app notices, so an assistant
 * that is down cannot deliver this one.
 */
export function AutomationOverdueEmail({ workspaceName, automations, url }: AutomationOverdueProps) {
  const list = automations.map(describe).join(', ');
  return (
    <BrandedEmail
      preview={automationOverdueSubject(automations)}
      heading="Your assistant stopped picking up scheduled work"
      intro={`In ${workspaceName}, no assistant has claimed ${list}. These run in the assistant you connected to Lobu, such as ChatGPT or Claude, and nothing runs until it checks Lobu for due work again.`}
      cta={url ? { href: url, label: 'Open in Lobu' } : undefined}
      afterCta="Open your assistant and ask it to check Lobu for due Automations. If you no longer use one of them, pause it in Lobu."
      footerNote="Lobu sends this once each time a schedule stops running."
    />
  );
}
