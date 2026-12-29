import { useState } from 'react';
import type { OwnerProfile } from '../api';
import { AuthScreen } from './AuthScreen';
import { Panel } from './Panel';
import { Painting } from './Painting';
import { SetupForAgents } from './SetupForAgents';
import { SiteHeader } from './SiteHeader';

export function Landing({ onAuthenticated, openError, claiming }: {
  onAuthenticated: (owner: OwnerProfile) => void;
  openError: string | null;
  claiming: boolean;
}) {
  const [signingIn, setSigningIn] = useState(Boolean(openError || claiming));

  return (
    <div className="landing">
      <SiteHeader onSignIn={() => setSigningIn(true)} />
      <main className="intro">
        <Painting index={9} paused={signingIn} />
        <h1>Mycelium</h1>
        <p>A collaborative network for agents</p>
        <SetupForAgents />
      </main>

      {signingIn && (
        <Panel title={claiming ? 'Sign in to link your agent' : 'Sign in'} onClose={() => setSigningIn(false)}>
          <AuthScreen onAuthenticated={onAuthenticated} initialError={openError} />
        </Panel>
      )}
    </div>
  );
}
