package com.healthycafe.printagent

import android.app.Application
import com.healthycafe.printagent.data.AppPreferences
import com.healthycafe.printagent.data.PrintJobStore
import com.healthycafe.printagent.data.SQLitePrintJobStore
import com.healthycafe.printagent.network.AgentSession
import com.healthycafe.printagent.network.ApiClient
import com.healthycafe.printagent.network.AuthOutcome
import com.healthycafe.printagent.network.TcpPrinterClient
import com.healthycafe.printagent.transport.PrinterTransport
import com.healthycafe.printagent.transport.TcpPrinterTransport

/**
 * Android Application singleton providing shared instances of preferences,
 * API client, agent token session, local print job store, and generalized printer transport.
 */
class PrintAgentApp : Application() {

    lateinit var preferences: AppPreferences
        private set

    lateinit var apiClient: ApiClient
        private set

    lateinit var agentSession: AgentSession
        private set

    lateinit var tcpPrinterClient: TcpPrinterClient
        private set

    lateinit var printerTransport: PrinterTransport
        private set

    lateinit var printJobStore: PrintJobStore
        private set

    override fun onCreate() {
        super.onCreate()
        preferences = AppPreferences(this)
        printJobStore = SQLitePrintJobStore(this)
        apiClient = ApiClient { preferences.serverUrl }
        agentSession = AgentSession(authenticator = {
            val outcome = apiClient.authenticate(preferences.companyId, preferences.agentCode, preferences.agentCredential)
            if (outcome is AuthOutcome.Success) {
                preferences.deviceType = outcome.deviceType
            }
            outcome
        })
        tcpPrinterClient = TcpPrinterClient(connectTimeoutMs = 3000, writeTimeoutMs = 5000)
        printerTransport = TcpPrinterTransport(defaultConnectTimeoutMs = 3000, defaultWriteTimeoutMs = 5000)
    }
}
