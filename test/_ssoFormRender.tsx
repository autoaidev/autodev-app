/**
 * Test-only entry. Bundled so the sign-in form and react-dom share one React.
 * Not a *.test.mts file. Import this bundle before a DOM exists, so the
 * window-focus idle timer is not armed.
 */
import React from 'react'
import { createRoot } from 'react-dom/client'
import { SignInForm } from '../src/renderer/src/components/office/SignInForm'
import { discoverSso, connect } from '../src/renderer/src/services/officeService'
import { RemoteRunModal } from '../src/renderer/src/modals/RemoteRunModal'
import { AppActionsProvider } from '../src/renderer/src/services/appActions'

export { React, createRoot, SignInForm, discoverSso, connect, RemoteRunModal, AppActionsProvider }
