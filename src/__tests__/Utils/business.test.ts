import { parseCatalogGraphQL, parseCollectionsGraphQL } from '../../Utils/business'

const product = {
	id: 'p1',
	name: 'Producto',
	retailer_id: 'r1',
	url: 'https://example.test/p1',
	description: 'desc',
	price: '1500',
	currency: 'MXN',
	is_hidden: 'true',
	media: {
		images: [
			{ request_image_url: 'https://example.test/small.jpg', original_image_url: 'https://example.test/big.jpg' }
		]
	},
	status_info: { status: 'APPROVED' }
}

describe('parseCatalogGraphQL', () => {
	it('maps MEX catalog products to the catalog shape', () => {
		const result = parseCatalogGraphQL({ product_catalog: { products: [product], paging: { after: 'cursor-2' } } })
		expect(result.nextPageCursor).toBe('cursor-2')
		expect(result.products).toEqual([
			{
				id: 'p1',
				imageUrls: { requested: 'https://example.test/small.jpg', original: 'https://example.test/big.jpg' },
				reviewStatus: { whatsapp: 'APPROVED' },
				availability: 'in stock',
				name: 'Producto',
				retailerId: 'r1',
				url: 'https://example.test/p1',
				description: 'desc',
				price: 1500,
				currency: 'MXN',
				isHidden: true
			}
		])
	})

	it('tolerates empty responses', () => {
		expect(parseCatalogGraphQL(undefined)).toEqual({ products: [], nextPageCursor: undefined })
		expect(parseCollectionsGraphQL(null)).toEqual({ collections: [] })
	})
})

describe('parseCollectionsGraphQL', () => {
	it('maps MEX collections with their products and status', () => {
		const result = parseCollectionsGraphQL({
			collections: [
				{
					id: 'c1',
					name: 'Colección',
					products: [product],
					status_info: { status: 'APPROVED', can_appeal: 'true' }
				}
			]
		})
		expect(result.collections).toHaveLength(1)
		expect(result.collections[0]!.id).toBe('c1')
		expect(result.collections[0]!.products[0]!.id).toBe('p1')
		expect(result.collections[0]!.status).toEqual({ status: 'APPROVED', canAppeal: true })
	})
})
