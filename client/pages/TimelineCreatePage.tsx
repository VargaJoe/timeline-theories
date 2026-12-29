import React from 'react';
import { PortableTools } from '../components/PortableTools';
import { TimelineCreateForm } from '../components/TimelineCreateForm';

export const TimelineCreatePage: React.FC = () => (
  <>
    <div style={{ maxWidth: 760, margin: '0 auto', padding: '0 16px' }}><PortableTools /></div>
    <TimelineCreateForm />
  </>
);
