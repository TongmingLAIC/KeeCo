import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  AgentComposer,
  AgentComposerInput,
  AgentComposerToolbar,
  AgentComposerAction
} from '../../src/client/components/advanced/AgentComposer';
import { createThemePackageCssVars } from '../../src/client/shared/theme';
import '../../src/client/components/advanced/AgentInputComposer.css';
import '../../src/client/app/kee/keeWorkspace.css';

const mode = new URLSearchParams(location.search).get('mode') === 'dark' ? 'dark' : 'light';
for (const [key, value] of Object.entries(createThemePackageCssVars('default', mode)))
  document.documentElement.style.setProperty(key, value);

function Fixture() {
  const [value, setValue] = useState('');
  return (
    <main className="kee-home">
      <button id="outside">和 Kee 对话</button>
      <section className="kee-home-composer">
        <h2>你和 Kee</h2>
        <div className="agent-input-composer" data-layout="single">
          <AgentComposer
            className="agent-home-composer-host"
            surfaceClassName="agent-home-composer"
          >
            <AgentComposerInput
              value={value}
              onValueChange={setValue}
              inputAriaLabel="message"
              placeholder="输入消息或任务…"
              wrapperClassName="agent-home-composer-input-stack"
            />
            <AgentComposerToolbar
              className="agent-home-composer-actions"
              start={<AgentComposerAction aria-label="添加">+</AgentComposerAction>}
              end={<AgentComposerAction aria-label="发送">↑</AgentComposerAction>}
            />
          </AgentComposer>
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
