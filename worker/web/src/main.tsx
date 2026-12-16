import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Layout } from '@/components/Layout';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ConnectPage } from '@/pages/ConnectPage';
import { PeoplePage } from '@/pages/PeoplePage';
import { PromptsPage } from '@/pages/PromptsPage';
import { RecordingPage } from '@/pages/RecordingPage';
import { RecordingsPage } from '@/pages/RecordingsPage';
import { UploadPage } from '@/pages/UploadPage';
import { VoicesPage } from '@/pages/VoicesPage';
import './index.css';

// Follow the system's light or dark appearance.
const dark = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => document.documentElement.classList.toggle('dark', dark.matches);
applyTheme();
dark.addEventListener('change', applyTheme);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider>
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<RecordingsPage />} />
          <Route path="recordings/:id" element={<RecordingPage />} />
          <Route path="upload" element={<UploadPage />} />
          <Route path="voices" element={<VoicesPage />} />
          <Route path="people" element={<PeoplePage />} />
          <Route path="prompts" element={<PromptsPage />} />
          {/* Not /mcp: that is the MCP server itself. */}
          <Route path="connect" element={<ConnectPage />} />
        </Route>
      </Routes>
    </BrowserRouter>
    </TooltipProvider>
  </StrictMode>,
);
