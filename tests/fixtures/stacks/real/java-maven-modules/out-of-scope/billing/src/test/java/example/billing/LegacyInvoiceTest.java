package example.billing;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

/** Pre-existing debt outside the task: this test already fails before the task starts. */
class LegacyInvoiceTest {
    @Test
    void legacyRounding() {
        assertEquals(10, Math.round(9.4f));
    }
}
