import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowUpRight, LogOut } from 'lucide-react';
import { send } from './api';
import { useSession } from './session';
import { useUI } from './ui';

const roleNames: Record<string, string> = {
  seller: 'Billing desk',
  staff: 'Delivery staff',
  admin: 'Admin',
  super_admin: 'Super admin',
};

/**
 * Frame for the team's control room. Staff work here all day, so it leaves out the shop's
 * announcement bar, search, menus and footer and gives the screen to the work itself.
 */
export function StaffShell({ children }: { children: ReactNode }) {
  const { user, csrfToken, reload } = useSession();
  const ui = useUI();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  // Staff screens are light: easier to read at a bright event stall. The shop stays dark.
  // Set on the page itself so pop-ups and messages shown above the screen match it.
  useEffect(() => {
    document.body.classList.add('staff-light');
    return () => document.body.classList.remove('staff-light');
  }, []);

  async function signOut() {
    setBusy(true);
    const ok = await ui.run(() => send('POST', '/auth/logout', {}, csrfToken), 'Signed out.');
    setBusy(false);
    if (ok) {
      reload();
      navigate('/account/login', { replace: true });
    }
  }

  return (
    <div className="staff-shell">
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="staff-topbar">
        <Link to="/admin" className="staff-brand" aria-label="Tiny Kars control room home">
          <img
            src={`${import.meta.env.BASE_URL}assets/brand/logo.jpg`}
            alt=""
            width="32"
            height="32"
          />
          <span>
            <b>Tiny Kars</b> Control room
          </span>
        </Link>
        <div className="staff-topbar-actions">
          {user && (
            <span className="staff-user">
              {user.name}
              {user.role && roleNames[user.role] && <small>{roleNames[user.role]}</small>}
            </span>
          )}
          <Link className="btn btn-small" to="/">
            Shop <ArrowUpRight size={14} />
          </Link>
          {user && (
            <button className="btn btn-small" type="button" onClick={signOut} disabled={busy}>
              <LogOut size={14} /> Sign out
            </button>
          )}
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
