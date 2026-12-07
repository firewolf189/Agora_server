import { useState } from 'react'
import { useI18n } from '../i18n.jsx'
import AdminDocsView from './AdminDocsView.jsx'
import AdminUsersView from './AdminUsersView.jsx'

// Admin-only settings page: user management and docs operations sit side by
// side as peer tabs under one "Settings" entry.
export default function AdminSettingsView({ currentUser }) {
  const { t } = useI18n()
  const [tab, setTab] = useState('users')
  return (
    <div className="admin-settings-view">
      <header className="admin-settings-header">
        <h2>{t('Settings')}</h2>
        <div className="admin-settings-tabs" role="tablist" aria-label={t('Settings sections')}>
          <button type="button" role="tab" id="settings-tab-users" aria-selected={tab === 'users'}
            className={tab === 'users' ? 'selected' : ''} onClick={() => setTab('users')}>
            {t('User management')}
          </button>
          <button type="button" role="tab" id="settings-tab-docs" aria-selected={tab === 'docs'}
            className={tab === 'docs' ? 'selected' : ''} onClick={() => setTab('docs')}>
            {t('Document management')}
          </button>
        </div>
      </header>
      <div className="admin-settings-body" role="tabpanel" aria-labelledby={tab === 'users' ? 'settings-tab-users' : 'settings-tab-docs'}>
        {tab === 'users' ? <AdminUsersView currentUser={currentUser} /> : <AdminDocsView />}
      </div>
    </div>
  )
}