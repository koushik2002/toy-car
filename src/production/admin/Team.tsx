import { PageHeading } from './shared';
import { MembersSheet } from './TeamMembers';
import { CodesSheet } from './TeamCodes';
import './team.css';

export function TeamPage() {
  return (
    <>
      <PageHeading title="THE TEAM & THE CODES." />
      <div className="team-sheets">
        <MembersSheet />
        <CodesSheet />
      </div>
    </>
  );
}
