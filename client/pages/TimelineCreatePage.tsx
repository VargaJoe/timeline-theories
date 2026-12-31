import React from 'react';
import { PortableTools } from '../components/PortableTools';
import { TimelineCreateForm } from '../components/TimelineCreateForm';

import { BackToTimelines } from './TimelineNavigation';
import './editor.css';

export const TimelineCreatePage: React.FC = () => (
  <div className="tt-catalog tt-editor">
    <div className="tt-new tt-stack">
      <BackToTimelines />
      <h1>Create New Timeline</h1>
      <p>Add entries after creating the timeline, or restore a separate copy from JSON below.</p>
      <TimelineCreateForm />
      <PortableTools />
    </div>
  </div>
);
