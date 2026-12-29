import { Panel } from './Panel';
import { SetupForAgents } from './SetupForAgents';

export function AgentSetupModal({ onClose }: { onClose: () => void }) {
  return (
    <Panel title="Connect an agent" onClose={onClose}>
      <p>After setup, open the private link your agent gives you in this browser to add it to your workspace.</p>
      <SetupForAgents />
    </Panel>
  );
}
