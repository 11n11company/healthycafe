package com.healthycafe.printagent.escpos

import com.healthycafe.printagent.data.PrintJobItem
import com.healthycafe.printagent.data.PrintJobPayload
import com.healthycafe.printagent.data.PrinterDeviceConfig
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EscPosBuilderArchitectureTest {

    @Test
    fun formats80mmKotWithAutoCutter() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "KITCHEN ORDER TICKET",
            header = "HealthyCafe Kitchen",
            orderType = "DINE_IN",
            tableNumber = "Table 12",
            kotNumber = "KOT-0042",
            items = listOf(
                PrintJobItem(itemName = "Crispy Chicken Burger", brandName = "HealthyCafe", quantity = 2)
            )
        )

        val bytes = builder.buildKot(payload)
        val text = String(bytes, Charsets.UTF_8)

        // Verifies content and 48-char divider presence
        assertTrue(text.contains("KITCHEN ORDER TICKET"))
        assertTrue(text.contains("Table 12"))
        assertTrue(text.contains("KOT-0042"))
        assertTrue(text.contains("Crispy Chicken Burger"))
        assertTrue(text.contains("=".repeat(48)))

        // Verifies cut command bytes: GS V 0x41 0x03 -> 0x1D 0x56 0x41 0x03
        val cutSequence = byteArrayOf(0x1D.toByte(), 0x56.toByte(), 0x41.toByte(), 0x03.toByte())
        assertTrue(bytesContains(bytes, cutSequence))
    }

    @Test
    fun formats58mmKotWith32ColumnDividers() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 58,
            charactersPerLine = 32,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "KITCHEN ORDER TICKET",
            header = "HealthyCafe Kitchen",
            tableNumber = "Table 5",
            kotNumber = "KOT-0010",
            items = listOf(PrintJobItem(itemName = "Espresso", brandName = "HealthyCafe", quantity = 1))
        )

        val bytes = builder.buildKot(payload)
        val text = String(bytes, Charsets.UTF_8)

        assertTrue(text.contains("Table 5"))
        assertTrue(text.contains("=".repeat(32)))
        assertFalse(text.contains("=".repeat(48)))
    }

    @Test
    fun omitsAutoCutterWhenDisabledInConfig() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = false
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "TEST SLIP",
            header = "HealthyCafe",
            items = emptyList()
        )

        val bytes = builder.buildTestPrint(payload)
        val cutSequence = byteArrayOf(0x1D.toByte(), 0x56.toByte(), 0x41.toByte(), 0x03.toByte())
        assertFalse(bytesContains(bytes, cutSequence))
    }

    @Test
    fun formatsReceiptWithCustomerNameWhenProvided() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "TAX INVOICE",
            header = "HealthyCafe",
            invoiceNumber = "INV-2026-0001",
            customerName = "John Doe",
            items = listOf(PrintJobItem(itemName = "Espresso", brandName = "HealthyCafe", quantity = 1, unitPrice = 120.0, lineTotal = 120.0))
        )

        val bytes = builder.buildReceipt(payload)
        val text = String(bytes, Charsets.UTF_8)

        assertTrue(text.contains("TAX INVOICE"))
        assertTrue(text.contains("INVOICE: INV-2026-0001"))
        assertTrue(text.contains("CUSTOMER: John Doe"))
    }

    @Test
    fun omitsCustomerLineWhenCustomerNameNullOrEmpty() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payloadWithoutCustomer = PrintJobPayload(
            title = "TAX INVOICE",
            header = "HealthyCafe",
            invoiceNumber = "INV-2026-0002",
            customerName = null,
            items = listOf(PrintJobItem(itemName = "Espresso", brandName = "8bit Cafe", quantity = 1, unitPrice = 120.0, lineTotal = 120.0))
        )

        val bytes = builder.buildReceipt(payloadWithoutCustomer)
        val text = String(bytes, Charsets.UTF_8)

        assertFalse(text.contains("CUSTOMER:"))
    }

    @Test
    fun includesTotalKitchenItemsAndUniqueLinesInKot() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "PARCEL / TAKEAWAY ORDER",
            header = "HealthyCafe",
            orderType = "PARCEL",
            parcelOrderNumber = "PCL-20261128-XXXX",
            kotNumber = "KOT-PCL-00023",
            cashierName = "Shibil",
            items = listOf(
                PrintJobItem(itemName = "Classic Cold Brew", brandName = "8bit Cafe", quantity = 1),
                PrintJobItem(itemName = "Grilled Chicken Club Sandwich", brandName = "Seri's Hub", quantity = 2, notes = "Extra spicy")
            )
        )

        val bytes = builder.buildKot(payload)
        val text = String(bytes, Charsets.UTF_8)

        assertTrue(text.contains("TOTAL KITCHEN ITEMS: 3"))
        assertFalse(text.contains("unique lines"))
        assertTrue(text.contains("HealthyCafe"))
        assertTrue(text.contains("PARCEL / TAKEAWAY ORDER"))
        assertTrue(text.contains("KOT-PCL-00023"))
        assertTrue(text.contains("REF: PCL-20261128-XXXX"))
        assertTrue(text.contains("CASHIER: Shibil"))
        assertTrue(text.contains("[ BRAND: 8BIT CAFE ]"))
        assertTrue(text.contains("Classic Cold Brew"))
        assertTrue(text.contains("[ BRAND: SERI'S HUB ]"))
        assertTrue(text.contains("Grilled Chicken Club Sandwich"))
        assertTrue(text.contains("* Note: Extra spicy *"))
        assertTrue(text.contains("[ END OF KITCHEN ORDER ]"))
    }

    @Test
    fun formatsCustomerTaxInvoiceWithAddressAndCleanFooter() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)
        val payload = PrintJobPayload(
            title = "TAX INVOICE",
            header = "HealthyCafe",
            address = null, // Should default to Swagathamad Kottakkal Malappuram Kerala
            invoiceNumber = "INV-202611-00024",
            cashierName = "Shibil",
            customerName = "John",
            items = listOf(PrintJobItem(itemName = "Classic Cold Brew", brandName = "8bit Cafe", quantity = 1, unitPrice = 170.0, lineTotal = 170.0)),
            subtotalGross = 170.0,
            totalTaxableAmount = 161.90,
            totalCgstAmount = 4.05,
            totalSgstAmount = 4.05,
            grandTotal = 170.0
        )

        val bytes = builder.buildReceipt(payload)
        val text = String(bytes, Charsets.UTF_8)

        assertTrue(text.contains("HealthyCafe"))
        assertTrue(text.contains("Swagathamad Kottakkal Malappuram Kerala"))
        assertTrue(text.contains("CUSTOMER: John"))
        assertTrue(text.contains("Thank you for visiting! Have a wonderful day."))
        // Ensure rounding adjustment row was removed from printed customer invoice
        assertFalse(text.contains("Rounding Adj:"))
        assertFalse(text.contains("ROUNDING ADJ"))
        // Ensure software branding was removed
        assertFalse(text.contains("HealthyCafe POS System"))
        assertFalse(text.contains("8bit Cafe & Seri's Hub POS System"))
    }

    @Test
    fun omitsCustomerLineForInvalidCustomerNames() {
        val config = PrinterDeviceConfig(
            paperWidthMm = 80,
            charactersPerLine = 48,
            autoCutter = true
        )
        val builder = EscPosBuilder(config)

        val invalidNames = listOf("N/A", "n/a", "Guest", "guest", "null", "undefined", "-", "none", "   ")
        for (invalid in invalidNames) {
            val payload = PrintJobPayload(
                title = "TAX INVOICE",
                header = "HealthyCafe",
                invoiceNumber = "INV-2026-TEST",
                customerName = invalid,
                items = listOf(PrintJobItem(itemName = "Espresso", brandName = "8bit Cafe", quantity = 1, unitPrice = 120.0, lineTotal = 120.0))
            )
            val bytes = builder.buildReceipt(payload)
            val text = String(bytes, Charsets.UTF_8)
            assertFalse("Should omit customer line for '$invalid'", text.contains("CUSTOMER:"))
        }
    }

    private fun bytesContains(source: ByteArray, target: ByteArray): Boolean {
        if (target.isEmpty() || source.size < target.size) return false
        for (i in 0..source.size - target.size) {
            var match = true
            for (j in target.indices) {
                if (source[i + j] != target[j]) {
                    match = false
                    break
                }
            }
            if (match) return true
        }
        return false
    }
}

