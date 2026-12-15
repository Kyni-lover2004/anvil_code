use win_install::{ANVIL_BUNDLE_ID, ANVIL_PUBLISHER, Product, publisher_for_bundle};

#[test]
fn anvil_product_isolates_folder_and_family() {
    let product = Product::from_build(
        Some("Anvil Code"),
        Some(ANVIL_BUNDLE_ID),
        Some("stable"),
        Some("anvilcode"),
        "2.5.1",
    );
    assert_eq!(product.name(), "Anvil Code");
    assert_eq!(product.id(), ANVIL_BUNDLE_ID);
    assert_eq!(product.folder(), "Anvil Code");
    assert_eq!(product.family(), ANVIL_BUNDLE_ID);
    assert_eq!(product.scheme(), "anvilcode");
    assert_eq!(publisher_for_bundle(Some(ANVIL_BUNDLE_ID)), ANVIL_PUBLISHER);
}
