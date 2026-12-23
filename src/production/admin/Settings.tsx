import { Link, useSearchParams } from 'react-router-dom';
import { useCallback, useEffect, useState } from 'react';
import { Empty } from '../ui';
import { HomepageSettings } from './HomepageSettings';
import { SettingsBarcodes } from './SettingsBarcodes';
import { SettingsTemplates } from './SettingsTemplates';
import { PageHeading, useRole } from './shared';
import './settings.css';

export type { LabelLayout } from './LabelDesigner';

const sections = [
  ['barcodes', 'Barcodes & reprints'],
  ['templates', 'Label templates'],
  ['homepage', 'Homepage products'],
] as const;
type Section = (typeof sections)[number][0];

export function SettingsPage() {
  const { superAdmin } = useRole();
  const [params, setParams] = useSearchParams();
  const asked = params.get('section');
  const section: Section = sections.some(([key]) => key === asked)
    ? (asked as Section)
    : 'barcodes';
  const [dirty, setDirty] = useState<Record<Section, boolean>>({
    barcodes: false,
    templates: false,
    homepage: false,
  });
  const anyDirty = Object.values(dirty).some(Boolean);
  const markBarcodes = useCallback((v: boolean) => setDirty((d) => ({ ...d, barcodes: v })), []);
  const markTemplates = useCallback((v: boolean) => setDirty((d) => ({ ...d, templates: v })), []);
  const markHomepage = useCallback((v: boolean) => setDirty((d) => ({ ...d, homepage: v })), []);

  // Closing the tab, or following a link out of Settings, asks first when something is unsaved.
  useEffect(() => {
    if (!anyDirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    const leave = (e: MouseEvent) => {
      const link = (e.target as HTMLElement | null)?.closest('a[href]');
      if (!link || link.getAttribute('target') === '_blank' || link.hasAttribute('download'))
        return;
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith('/') || href.startsWith('/admin/settings')) return;
      if (!window.confirm('You have unsaved changes in Settings. Leave without saving?')) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', warn);
    document.addEventListener('click', leave, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('click', leave, true);
    };
  }, [anyDirty]);

  if (!superAdmin)
    return <Empty title="Super-admin settings" detail="This area is restricted to super admins." />;
  return (
    <>
      <PageHeading title="Settings" />
      <div className="billing-page set-page">
        <div className="settings-nav" role="group" aria-label="Settings sections">
          {sections.map(([key, label]) => (
            <button
              key={key}
              className="btn"
              aria-pressed={section === key}
              onClick={() => setParams(key === 'barcodes' ? {} : { section: key })}
            >
              {label}
              {dirty[key] && <span className="set-dot" aria-hidden="true" />}
            </button>
          ))}
          <Link className="btn set-nav-end" to="/admin/billing?view=settings">
            Bill template & settings
          </Link>
        </div>
        <div hidden={section !== 'homepage'}>
          <HomepageSettings onDirty={markHomepage} />
        </div>
        <div hidden={section !== 'barcodes'}>
          <SettingsBarcodes initialQuery={params.get('serial') ?? ''} onDirty={markBarcodes} />
        </div>
        <div hidden={section !== 'templates'}>
          <SettingsTemplates onDirty={markTemplates} />
        </div>
      </div>
    </>
  );
}
