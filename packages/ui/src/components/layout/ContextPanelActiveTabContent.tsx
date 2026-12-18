import type { ReactNode } from 'react';

import { PagesTab } from '@/components/chat/sharePages/inbox/PagesTab';
import { WorkflowsPanel } from '@/components/chat/workflows/WorkflowsPanel';
import { TrackerItemView } from '@/components/views/TrackerItemView';
import { ContextPanelContent } from './ContextSidebarTab';
import { ContextPanelHeaderSlotProvider } from './contextPanelHeaderSlot';
import { ProjectContextPanel } from './RightSidebarTabs';
import { PullRequestPanelContent } from './PullRequestPanelContent';
import { LiveVoicePanel } from './panels/LiveVoicePanel';
import type { ContextPanelTab } from '@/stores/ui/types';

type Props = {
  activeTab: ContextPanelTab | null;
  contentShown: boolean;
  effectiveDirectory: string;
  headerSlotEl: HTMLElement | null;
  isOpen: boolean;
};

export const renderContextPanelActiveTabContent = ({
  activeTab,
  contentShown,
  effectiveDirectory,
  headerSlotEl,
  isOpen,
}: Props): ReactNode => {
  switch (activeTab?.mode) {
    case 'context':
      return <ContextPanelHeaderSlotProvider value={headerSlotEl}><ContextPanelContent visible={contentShown} /></ContextPanelHeaderSlotProvider>;
    case 'pr':
      return activeTab.targetPath
        ? (
          <TrackerItemView
            key={activeTab.id}
            url={activeTab.targetPath}
            directory={activeTab.targetDirectory ?? effectiveDirectory}
            panelDirectory={effectiveDirectory}
            tabId={activeTab.id}
            foreign={Boolean(activeTab.targetDirectory)}
            visible={isOpen}
          />
        )
        : <PullRequestPanelContent directory={effectiveDirectory} />;
    case 'notes':
      return <ContextPanelHeaderSlotProvider value={headerSlotEl}><ProjectContextPanel visible={isOpen} /></ContextPanelHeaderSlotProvider>;
    case 'voice':
      return <LiveVoicePanel />;
    case 'workflows':
      return <ContextPanelHeaderSlotProvider value={headerSlotEl}><WorkflowsPanel directory={effectiveDirectory || null} /></ContextPanelHeaderSlotProvider>;
    case 'pages':
      return activeTab.targetPath ? null : <PagesTab />;
    default:
      return null;
  }
};
