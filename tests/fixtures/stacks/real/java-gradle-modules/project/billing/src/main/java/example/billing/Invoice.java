package example.billing;

public final class Invoice {
    private Invoice() {
    }

    /** Adds the fixed invoice fee. */
    public static int withFee(int value) {
        return value + 1;
    }
}
