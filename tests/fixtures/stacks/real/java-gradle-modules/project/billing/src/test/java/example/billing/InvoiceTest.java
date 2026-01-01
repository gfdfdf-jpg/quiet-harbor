package example.billing;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class InvoiceTest {
    @Test
    void addsFee() {
        assertEquals(3, Invoice.withFee(2));
    }
}
