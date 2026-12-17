package com.healthycafe.printagent.escpos

import com.healthycafe.printagent.data.PrintJobPayload
import com.healthycafe.printagent.data.PrinterDeviceConfig
import java.io.ByteArrayOutputStream
import java.nio.charset.Charset
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * High-performance ESC/POS Binary Command Generator for 80mm and 58mm Thermal Printers.
 * Printer-independent: generates standard ESC/POS commands with configurable character
 * encoding, dynamic column sizing, multi-brand headers, and cutter triggers.
 */
class EscPosBuilder(
    private val cpl: Int = 48,
    private val paperWidthMm: Int = 80,
    private val encoding: String = "UTF-8",
    private val autoCutter: Boolean = true
) {

    constructor(config: PrinterDeviceConfig) : this(
        cpl = config.charactersPerLine,
        paperWidthMm = config.paperWidthMm,
        encoding = config.characterEncoding,
        autoCutter = config.autoCutter
    )

    private val stream = ByteArrayOutputStream()
    private val charset: Charset = try {
        Charset.forName(encoding)
    } catch (_: Exception) {
        Charset.forName("UTF-8")
    }

    companion object {
        val ESC: Byte = 0x1B
        val GS: Byte = 0x1D
        val LF: Byte = 0x0A

        val INIT = byteArrayOf(ESC, 0x40)
        val ALIGN_LEFT = byteArrayOf(ESC, 0x61, 0x00)
        val ALIGN_CENTER = byteArrayOf(ESC, 0x61, 0x01)
        val ALIGN_RIGHT = byteArrayOf(ESC, 0x61, 0x02)

        val BOLD_ON = byteArrayOf(ESC, 0x45, 0x01)
        val BOLD_OFF = byteArrayOf(ESC, 0x45, 0x00)

        val TEXT_NORMAL = byteArrayOf(GS, 0x21, 0x00)
        val TEXT_DOUBLE_HEIGHT = byteArrayOf(GS, 0x21, 0x01)
        val TEXT_DOUBLE_WIDTH = byteArrayOf(GS, 0x21, 0x10)
        val TEXT_DOUBLE_SIZE = byteArrayOf(GS, 0x21, 0x11)

        val CUT_PAPER = byteArrayOf(GS, 0x56, 0x41, 0x03) // Feed 3 lines & partial cut
    }

    private fun sanitizeText(input: String): String {
        return input
            .replace("₹", "Rs. ")
            .replace("\u20B9", "Rs. ")
    }

    private fun isValidCustomerName(name: String?): Boolean {
        if (name.isNullOrBlank()) return false
        val trimmed = name.trim().lowercase(Locale.getDefault())
        return trimmed != "n/a" &&
                trimmed != "na" &&
                trimmed != "guest" &&
                trimmed != "null" &&
                trimmed != "undefined" &&
                trimmed != "-" &&
                trimmed != "none"
    }

    private fun formatTitleCase(input: String): String {
        return input.split(" ")
            .filter { it.isNotEmpty() }
            .joinToString(" ") { word ->
                word.lowercase(Locale.getDefault())
                    .replaceFirstChar { if (it.isLowerCase()) it.titlecase(Locale.getDefault()) else it.toString() }
            }
    }

    fun wrapText(text: String, maxWidth: Int): List<String> {
        if (text.length <= maxWidth) return listOf(text)
        val words = text.split(" ")
        val lines = mutableListOf<String>()
        var current = StringBuilder()

        for (w in words) {
            if (w.length > maxWidth) {
                if (current.isNotEmpty()) {
                    lines.add(current.toString())
                    current = StringBuilder()
                }
                var rem = w
                while (rem.length > maxWidth) {
                    lines.add(rem.substring(0, maxWidth))
                    rem = rem.substring(maxWidth)
                }
                current.append(rem)
            } else if (current.length + w.length + (if (current.isEmpty()) 0 else 1) <= maxWidth) {
                if (current.isNotEmpty()) current.append(" ")
                current.append(w)
            } else {
                lines.add(current.toString())
                current = StringBuilder(w)
            }
        }
        if (current.isNotEmpty()) {
            lines.add(current.toString())
        }
        return lines
    }

    fun init(): EscPosBuilder {
        stream.write(INIT)
        return this
    }

    fun alignLeft(): EscPosBuilder {
        stream.write(ALIGN_LEFT)
        return this
    }

    fun alignCenter(): EscPosBuilder {
        stream.write(ALIGN_CENTER)
        return this
    }

    fun alignRight(): EscPosBuilder {
        stream.write(ALIGN_RIGHT)
        return this
    }

    fun bold(on: Boolean): EscPosBuilder {
        stream.write(if (on) BOLD_ON else BOLD_OFF)
        return this
    }

    fun doubleSize(on: Boolean): EscPosBuilder {
        stream.write(if (on) TEXT_DOUBLE_SIZE else TEXT_NORMAL)
        return this
    }

    fun line(text: String = ""): EscPosBuilder {
        if (text.isNotEmpty()) {
            val sanitized = sanitizeText(text)
            val bytes = sanitized.toByteArray(charset)
            stream.write(bytes)
        }
        stream.write(LF.toInt())
        return this
    }

    fun feed(lines: Int = 1): EscPosBuilder {
        for (i in 0 until lines) {
            stream.write(LF.toInt())
        }
        return this
    }

    fun divider(char: Char = '-'): EscPosBuilder {
        line(char.toString().repeat(cpl))
        return this
    }

    fun doubleDivider(): EscPosBuilder {
        line("=".repeat(cpl))
        return this
    }

    fun twoColumns(left: String, right: String): EscPosBuilder {
        val totalSpace = cpl - left.length - right.length
        if (totalSpace <= 0) {
            line("$left $right")
        } else {
            line(left + " ".repeat(totalSpace) + right)
        }
        return this
    }

    fun cut(): EscPosBuilder {
        feed(3)
        if (autoCutter) {
            stream.write(CUT_PAPER)
        } else {
            feed(2)
        }
        return this
    }

    fun toByteArray(): ByteArray = stream.toByteArray()

    // -------------------------------------------------------------
    // TEMPLATE BUILDERS: KOT, RECEIPT, TEST SLIP
    // -------------------------------------------------------------

    /**
     * Builds Kitchen Order Ticket (KOT) for DINE-IN or PARCEL orders.
     */
    fun buildKot(payload: PrintJobPayload): ByteArray {
        init()
        alignCenter()
        doubleDivider()

        // Shop Branding Header
        doubleSize(true).bold(true)
        line(payload.header.ifEmpty { "HealthyCafe" })
        doubleSize(false)

        bold(true)
        line(payload.title.ifEmpty { if (payload.orderType == "PARCEL") "PARCEL / TAKEAWAY ORDER" else "DINE-IN KOT" })
        bold(false)

        if (payload.isReprint) {
            bold(true)
            line("*** DUPLICATE / REPRINT ***")
            bold(false)
        } else if (payload.isAdditional || (payload.batchNumber ?: 1) > 1) {
            bold(true)
            val batch = payload.batchNumber ?: 2
            line("*** ADDITIONAL ORDER (BATCH #$batch) ***")
            bold(false)
        }
        divider('-')

        alignLeft()
        val kotNum = payload.kotNumber ?: "KOT-${System.currentTimeMillis() % 100000}"
        val batchStr = payload.batchNumber?.let { " (B#$it)" } ?: ""
        line("ORDER: $kotNum$batchStr")

        val orderTypeLabel = if (payload.orderType == "PARCEL") "PARCEL / TAKEAWAY" else "DINE-IN"
        line("TYPE: $orderTypeLabel")

        if (payload.orderType == "PARCEL") {
            line("REF: ${payload.parcelOrderNumber ?: "COUNTER"}")
        } else {
            line("TABLE: ${payload.tableNumber ?: "N/A"}")
        }

        if (!payload.invoiceNumber.isNullOrBlank() && payload.invoiceNumber != "N/A") {
            line("INV: ${payload.invoiceNumber}")
        }

        val staffName = payload.cashierName ?: payload.waiterName ?: "Staff"
        val staffRole = if (payload.waiterName != null && payload.cashierName == null) "WAITER: $staffName" else "CASHIER: $staffName"
        line(staffRole)

        val timeStr = SimpleDateFormat("dd/MM/yyyy hh:mm a", Locale.getDefault()).format(Date())
        line("DATE: $timeStr")

        divider('-')
        bold(true)
        val is58mm = cpl <= 35
        if (is58mm) {
            line("QTY  ITEM DESCRIPTION   NOTES")
        } else {
            line("QTY     ITEM DESCRIPTION       NOTES")
        }
        bold(false)
        divider('-')

        // Group items by brand for kitchen clarity
        val groupedByBrand = payload.items.groupBy { it.brandName.ifEmpty { "8BIT CAFE" } }

        for ((brand, items) in groupedByBrand) {
            bold(true)
            line("[ BRAND: ${brand.uppercase(Locale.getDefault())} ]")
            bold(false)

            for (item in items) {
                val qtyStr = "${item.quantity}".padEnd(if (is58mm) 5 else 8)
                line("$qtyStr${item.itemName}")
                if (!item.notes.isNullOrBlank()) {
                    line("        * Note: ${item.notes.trim()} *")
                }
            }
            divider('-')
        }

        alignCenter()
        val totalKitchenItems = payload.items.sumOf { it.quantity }
        bold(true)
        line("TOTAL KITCHEN ITEMS: $totalKitchenItems")
        bold(false)
        divider('-')
        line("[ END OF KITCHEN ORDER ]")

        cut()
        return toByteArray()
    }

    /**
     * Builds Customer Tax Invoice Receipt for Counter Billing printer. (Findings 17, 18, 19)
     */
    fun buildReceipt(payload: PrintJobPayload): ByteArray {
        init()
        alignCenter()
        doubleDivider()

        // Shop Branding Header
        doubleSize(true).bold(true)
        line(payload.header.ifEmpty { "HealthyCafe" })
        doubleSize(false)

        bold(true)
        line(payload.title.ifEmpty { "TAX INVOICE" })
        bold(false)

        val rawAddress = payload.address?.trim()
        val defaultAddress = ""
        val addressToPrint = if (rawAddress.isNullOrBlank() || rawAddress.contains("Main Street", ignoreCase = true)) {
            defaultAddress
        } else {
            formatTitleCase(rawAddress)
        }
        line(addressToPrint)

        if (!payload.gstin.isNullOrBlank()) {
            line("GSTIN: ${payload.gstin}")
        }
        divider('-')

        alignLeft()
        val dateFormatted = SimpleDateFormat("dd/MM/yyyy hh:mm a", Locale.getDefault()).format(Date())
        twoColumns("INVOICE: ${payload.invoiceNumber ?: "N/A"}", dateFormatted)
        val orderTypeDesc = if (payload.orderType == "PARCEL") {
            "PARCEL" + (if (!payload.parcelOrderNumber.isNullOrBlank()) " (Ref: ${payload.parcelOrderNumber})" else "")
        } else {
            "DINE-IN" + (if (!payload.tableNumber.isNullOrBlank()) " (Table: ${payload.tableNumber})" else "")
        }
        line("ORDER: $orderTypeDesc")
        line("CASHIER: ${payload.cashierName ?: "Cashier"}")

        if (isValidCustomerName(payload.customerName)) {
            line("CUSTOMER: ${payload.customerName!!.trim()}")
        }

        if (payload.isReprint) {
            divider('-')
            alignCenter()
            bold(true)
            line("*** DUPLICATE / REPRINT ***")
            bold(false)
            alignLeft()
        }
        divider('-')

        val is58mm = cpl <= 35
        val nameColWidth = if (is58mm) 14 else 22
        val qtyColWidth = if (is58mm) 3 else 4
        val rateColWidth = if (is58mm) 6 else 9
        val amtColWidth = if (is58mm) 7 else 10

        bold(true)
        if (is58mm) {
            line(String.format("%-${nameColWidth}s %${qtyColWidth}s %${rateColWidth}s %${amtColWidth}s", "ITEM", "QTY", "RATE", "AMT"))
        } else {
            line(String.format("%-${nameColWidth}s %${qtyColWidth}s %${rateColWidth}s %${amtColWidth}s", "ITEM", "QTY", "RATE", "AMOUNT"))
        }
        bold(false)
        divider('-')

        for (item in payload.items) {
            val nameLines = wrapText(item.itemName, nameColWidth)
            val firstName = nameLines.firstOrNull() ?: item.itemName
            val qty = "${item.quantity}".padStart(qtyColWidth)
            val rate = String.format(Locale.US, "%.2f", item.unitPrice).padStart(rateColWidth)
            val amt = String.format(Locale.US, "%.2f", item.lineTotal).padStart(amtColWidth)
            line(String.format("%-${nameColWidth}s %s %s %s", firstName, qty, rate, amt))

            for (i in 1 until nameLines.size) {
                line("  " + nameLines[i])
            }
        }

        divider('-')
        alignRight()
        twoColumns("Gross Subtotal:", String.format(Locale.US, "Rs. %.2f", payload.subtotalGross))
        if (payload.totalTaxableAmount > 0) {
            twoColumns("Taxable Value:", String.format(Locale.US, "Rs. %.2f", payload.totalTaxableAmount))
        }
        if (payload.totalCgstAmount > 0) {
            twoColumns("CGST Amount:", String.format(Locale.US, "Rs. %.2f", payload.totalCgstAmount))
        }
        if (payload.totalSgstAmount > 0) {
            twoColumns("SGST Amount:", String.format(Locale.US, "Rs. %.2f", payload.totalSgstAmount))
        }

        doubleDivider()
        bold(true).doubleSize(true)
        twoColumns("TOTAL:", String.format(Locale.US, "Rs. %.2f", payload.grandTotal))
        doubleSize(false).bold(false)
        doubleDivider()

        // Tender Breakdown
        alignLeft()
        bold(true).line("PAYMENT DETAILS:").bold(false)
        for (pay in payload.payments) {
            twoColumns("  ${pay.method}:", String.format(Locale.US, "Rs. %.2f", pay.amount))
        }
        divider('-')

        alignCenter()
        line("Thank you for visiting! Have a wonderful day.")

        // Optional Group Loyalty QR & Bill OTP footer (Counters/Receipts ONLY, never KOTs)
        val groupBlock = payload.groupCheckin
        if (groupBlock != null && !groupBlock.checkinUrl.isNullOrBlank()) {
            line("")
            divider('-')
            bold(true).line("JOIN GROUP LOYALTY ON THIS BILL").bold(false)
            if (!groupBlock.joinOtp.isNullOrBlank()) {
                bold(true).doubleSize(true)
                line("OTP: ${groupBlock.joinOtp}")
                doubleSize(false).bold(false)
            }
            if (groupBlock.additionalGuestSlots != null) {
                line("Guest Slots: ${groupBlock.additionalGuestSlots} | Valid: ${groupBlock.validityMinutes ?: 15} min")
            }
            writeQrCode(groupBlock.checkinUrl)
            line("Scan QR to join loyalty for this bill")
            divider('-')
        }

        cut()
        return toByteArray()
    }

    /**
     * Emits standard ESC/POS QR Code commands (GS ( k) for customer receipt QR links.
     */
    private fun writeQrCode(data: String, moduleSize: Int = 5) {
        val urlBytes = data.toByteArray(Charset.forName("UTF-8"))
        val storeLen = urlBytes.size + 3
        val pL = (storeLen and 0xFF).toByte()
        val pH = ((storeLen shr 8) and 0xFF).toByte()

        alignCenter()
        // Select QR Model 2
        stream.write(byteArrayOf(GS, 0x28, 0x6B, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00))
        // Set QR module size (clamped 3..8)
        val clampedSize = moduleSize.coerceIn(3, 8).toByte()
        stream.write(byteArrayOf(GS, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x43, clampedSize))
        // Error correction level M (49)
        stream.write(byteArrayOf(GS, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x45, 0x31))
        // Store symbol data
        stream.write(byteArrayOf(GS, 0x28, 0x6B, pL, pH, 0x31, 0x50, 0x30))
        stream.write(urlBytes)
        // Print stored symbol
        stream.write(byteArrayOf(GS, 0x28, 0x6B, 0x03, 0x00, 0x31, 0x51, 0x30))
        stream.write(byteArrayOf(LF))
    }

    /**
     * Builds Dedicated Diagnostic Test Print. (Finding 20)
     */
    fun buildTestPrint(payload: PrintJobPayload): ByteArray {
        init()
        alignCenter()
        doubleDivider()
        bold(true).doubleSize(true)
        line(payload.header.ifEmpty { "HealthyCafe" })
        doubleSize(false)
        line(payload.title.ifEmpty { "TEST PRINT" })
        doubleDivider()

        alignLeft()
        if (payload.testLines.isNotEmpty()) {
            for (testLine in payload.testLines) {
                line(testLine)
            }
        } else {
            line("Printer Name:  POS Diagnostic Printer")
            line("Paper Width:   ${paperWidthMm}mm ($cpl CPL)")
            line("Timestamp:     ${SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()).format(Date())}")
            divider('-')
            line("TCP Socket Connection & ESC/POS Command Engine OK")
        }

        doubleDivider()
        alignCenter()
        line("[ END OF TEST PRINT ]")
        cut()
        return toByteArray()
    }

    /**
     * Builds Kitchen Cancellation Ticket. (Finding 14)
     */
    fun buildKotCancellation(payload: PrintJobPayload): ByteArray {
        init()
        alignCenter()
        doubleDivider()

        bold(true).doubleSize(true)
        line("CANCELLATION KOT")
        doubleSize(false)
        line("IMPORTANT: CANCELLATION")
        bold(false)
        line(payload.header.ifEmpty { "HealthyCafe" })
        doubleDivider()

        alignLeft()
        val kotNum = payload.originalKotNumber ?: payload.kotNumber ?: "N/A"
        val orderRef = payload.orderReference ?: if (payload.orderType == "PARCEL") {
            payload.parcelOrderNumber ?: "Counter"
        } else {
            "Table ${payload.tableNumber ?: "N/A"}"
        }
        line("ORDER: $orderRef")
        twoColumns("ORIGINAL KOT: $kotNum", "TIME: ${SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())}")
        val orderTypeDesc = if (payload.orderType == "PARCEL") {
            "REF: ${payload.parcelOrderNumber ?: "Counter"}"
        } else {
            "TABLE: ${payload.tableNumber ?: "N/A"}"
        }
        twoColumns("TYPE: ${payload.orderType}", orderTypeDesc)

        val cancelledBy = payload.cancelledByName ?: payload.cashierName
        if (!cancelledBy.isNullOrBlank()) {
            val roleSuffix = if (!payload.cancelledByRole.isNullOrBlank()) " (${payload.cancelledByRole})" else ""
            line("CANCELLED BY: $cancelledBy$roleSuffix")
        }
        val reasonText = payload.cancellationReason ?: payload.reprintReason
        if (!reasonText.isNullOrBlank()) {
            line("REASON: $reasonText")
        }
        doubleDivider()

        bold(true)
        twoColumns("ITEM", "QTY")
        bold(false)
        divider('-')
        for (item in payload.items) {
            twoColumns("[CANCELLED] ${item.itemName}", "${item.quantity}x")
            if (!item.notes.isNullOrBlank()) {
                line("  Note: ${item.notes}")
            }
        }
        doubleDivider()
        alignCenter()
        bold(true)
        line("IMPORTANT: CANCELLATION")
        line("DO NOT PREPARE")
        bold(false)
        doubleDivider()
        cut()
        return toByteArray()
    }

    /**
     * Builds Diagnostic Test Slip.
     */
    fun buildTestSlip(printerRole: String, ip: String, port: Int): ByteArray {
        init()
        alignCenter()
        doubleDivider()
        bold(true).doubleSize(true)
        line("HealthyCafe")
        doubleSize(false)
        line("PRINTER DIAGNOSTIC TEST")
        doubleDivider()

        alignLeft()
        line("Target Role:   $printerRole")
        line("IP Address:    $ip")
        line("TCP Port:      $port")
        line("Paper Width:   ${paperWidthMm}mm ($cpl CPL)")
        line("Timestamp:     ${SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()).format(Date())}")
        divider('-')
        line("Testing Wi-Fi ESC/POS Direct Socket Connection...")
        line("012345678901234567890123456789012345678901234567")
        line("Status: READY - Socket connection & print OK")
        doubleDivider()
        alignCenter()
        line("[ END OF TEST ]")
        cut()
        return toByteArray()
    }
}
