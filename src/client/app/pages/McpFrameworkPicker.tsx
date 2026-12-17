import { useId } from 'react';
import { GitHubLogo } from '@keeco/shared/assets/logos/vendors';
import { Check } from 'lucide-react';
import { ChoiceInput } from '@keeco/components/basic';
import {
  mcpFrameworkNames,
  mcpFrameworks,
  type McpClientKind,
  type McpFramework
} from '@keeco/contracts';
import { mcpClientLogoUrls } from '@keeco/shared/assets/logos/mcpClients';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function McpFrameworkIcon({ framework }: { framework: McpClientKind }) {
  if (framework === 'copilot-cli') return <GitHubLogo className="mcp-framework-icon" aria-hidden />;
  return <img src={mcpClientLogoUrls[framework]} alt="" className="mcp-framework-icon" />;
}

export function McpFrameworkPicker({
  framework,
  disabled,
  onChange
}: {
  framework: McpFramework;
  disabled: boolean;
  onChange(framework: McpFramework): void;
}) {
  const group = useId();
  return (
    <div className="mcp-framework-choices" role="radiogroup" aria-label={copy('智能体框架')}>
      {mcpFrameworks.map((value) => (
        <ChoiceInput
          type="radio"
          presentation="compact"
          name={group}
          key={value}
          value={value}
          checked={framework === value}
          disabled={disabled}
          onChange={() => onChange(value)}
        >
          <span className="mcp-framework-option">
            <McpFrameworkIcon framework={value} />
            {mcpFrameworkNames[value]}
            {framework === value && <Check size={14} aria-hidden />}
          </span>
        </ChoiceInput>
      ))}
    </div>
  );
}
