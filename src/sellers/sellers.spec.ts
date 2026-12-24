import { Test, TestingModule } from '@nestjs/testing';
import { Language } from '../graphql/enums';
import { SellersService } from './sellers.service';
import { PrismaService } from '../prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { PointsService } from '../points/points.service';
import {
  BusinessApprovalStatus,
  BusinessType,
  SellerType,
} from '../graphql/enums';
import { sellerMessages } from './sellers.i18n';
import { legalMessages } from '../legal/legal.i18n';
import * as bcrypt from 'bcrypt';

jest.mock('bcrypt');

describe('SellersService', () => {
  let service: SellersService;
  let prisma: any;
  let mailService: any;

  const mockSeller = {
    id: 'seller-123',
    email: 'test@example.com',
    password: 'hashed-password',
    sellerType: SellerType.PERSON,
    isActive: true,
    isVerified: false,
    points: 0,
    sellerLevelId: 1,
    country: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const mockPersonProfile = {
    id: 1,
    sellerId: 'seller-123',
    firstName: 'John',
    lastName: 'Doe',
    birthday: new Date('1990-01-01'),
  };

  const mockBusinessProfile = {
    id: 1,
    sellerId: 'seller-123',
    businessName: 'Acme Corp',
    businessType: 'RETAIL',
    updatedAt: new Date(),
  };

  const mockSellerLevel = {
    id: 1,
    levelName: 'Bronze',
    description: 'Entry level',
  };

  const mockPointsService = {
    award: jest.fn().mockResolvedValue(10),
    updateLevel: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const mockPrismaService = {
      seller: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(),
        update: jest.fn(),
      },
      personProfile: {
        create: jest.fn(),
        update: jest.fn(),
      },
      businessProfile: {
        create: jest.fn(),
        update: jest.fn(),
      },
      sellerLevel: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
      },
      sellerPreferences: {
        upsert: jest.fn(),
      },
      pointsByTransactionKind: {
        findFirst: jest.fn().mockResolvedValue({ pointsAwarded: 10 }),
      },
      admin: {
        findUnique: jest.fn(),
      },
      termsVersion: {
        findFirst: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    const mockMailService = {
      sendWelcomeEmail: jest.fn(),
      sendBusinessApplicationReceivedEmail: jest.fn(),
      sendBusinessApplicationReviewEmail: jest.fn(),
      sendBusinessApprovedEmail: jest.fn(),
      sendBusinessRejectedEmail: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SellersService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: MailService,
          useValue: mockMailService,
        },
        {
          provide: PointsService,
          useValue: mockPointsService,
        },
      ],
    }).compile();

    service = module.get<SellersService>(SellersService);
    prisma = module.get(PrismaService);
    mailService = module.get(MailService);

    (bcrypt.genSalt as jest.Mock).mockResolvedValue('salt');
    (bcrypt.hash as jest.Mock).mockResolvedValue('hashed-password');
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('getSellers', () => {
    // Every call below without an adminId is a public listing, which shows
    // approved businesses only: never pending or rejected ones, and never
    // private individuals (USR-2).
    const APPROVED = BusinessApprovalStatus.APPROVED;
    const usersAdmin = {
      adminType: 'PLATFORM',
      role: 'MODERATOR',
      permissions: ['MANAGE_USERS'],
      isActive: true,
      sellerId: null,
    };

    it('should return a paginated list of sellers successfully', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);
      prisma.seller.count.mockResolvedValue(1);

      const result = await service.getSellers({
        language: Language.ES,
      });

      expect(result.nodes).toEqual(sellers);
      expect(result.pageInfo.totalCount).toBe(1);
      expect(result.pageInfo.currentPage).toBe(1);
      expect(result.pageInfo.pageSize).toBe(20);
      expect(prisma.seller.findMany).toHaveBeenCalledWith({
        where: { businessProfile: { approvalStatus: APPROVED } },
        include: expect.any(Object),
        orderBy: { createdAt: 'desc' },
        take: 20,
        skip: 0,
      });
    });

    it('should return sellers for a guest request without authentication', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);
      prisma.seller.count.mockResolvedValue(1);

      const result = await service.getSellers({ language: Language.ES });

      expect(result.nodes).toEqual(sellers);
      expect(prisma.seller.findMany).toHaveBeenCalled();
    });

    it('should filter sellers by the counties they are located in', async () => {
      prisma.seller.findMany.mockResolvedValue([mockSeller]);

      await service.getSellers({ language: Language.ES, countyIds: [10, 11] });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            countyId: { in: [10, 11] },
            businessProfile: { approvalStatus: APPROVED },
          },
        }),
      );
    });

    it('should match no one for an empty county list', async () => {
      prisma.seller.findMany.mockResolvedValue([]);

      await service.getSellers({ language: Language.ES, countyIds: [] });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ countyId: { in: [] } }),
        }),
      );
    });

    it('should filter sellers by sellerType', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        sellerType: SellerType.PERSON,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            sellerType: SellerType.PERSON,
            businessProfile: { approvalStatus: APPROVED },
          },
        }),
      );
    });

    it('should filter sellers by isActive', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        isActive: true,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            isActive: true,
            businessProfile: { approvalStatus: APPROVED },
          },
        }),
      );
    });

    it('should filter sellers by isVerified', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        isVerified: true,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            isVerified: true,
            businessProfile: { approvalStatus: APPROVED },
          },
        }),
      );
    });

    it('should include MIXED sellers when filtering by RETAIL businessType', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        businessType: BusinessType.RETAIL,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            businessProfile: {
              businessType: {
                in: [BusinessType.RETAIL, BusinessType.MIXED],
              },
              approvalStatus: APPROVED,
            },
          },
        }),
      );
    });

    it('should include MIXED sellers when filtering by SERVICES businessType', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        businessType: BusinessType.SERVICES,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            businessProfile: {
              businessType: {
                in: [BusinessType.SERVICES, BusinessType.MIXED],
              },
              approvalStatus: APPROVED,
            },
          },
        }),
      );
    });

    it('should combine businessType and searchQuery filters without overwriting either', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        businessType: BusinessType.RETAIL,
        searchQuery: 'acme',
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [{ email: { contains: 'acme', mode: 'insensitive' } }],
            businessProfile: {
              businessType: {
                in: [BusinessType.RETAIL, BusinessType.MIXED],
              },
              approvalStatus: APPROVED,
            },
          },
        }),
      );
    });

    it('should list approved businesses only when businessType is omitted', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { businessProfile: { approvalStatus: APPROVED } },
        }),
      );
    });

    it('should ignore an approvalStatus filter from the public', async () => {
      prisma.seller.findMany.mockResolvedValue([]);

      await service.getSellers({
        language: Language.ES,
        approvalStatus: BusinessApprovalStatus.PENDING,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { businessProfile: { approvalStatus: APPROVED } },
        }),
      );
    });

    it('should reject an admin token without MANAGE_USERS as FORBIDDEN', async () => {
      prisma.admin.findUnique.mockResolvedValue({
        ...usersAdmin,
        adminType: 'BUSINESS',
      });

      await expect(
        service.getSellers({ language: Language.ES, adminId: 'admin-biz' }),
      ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
      expect(prisma.seller.findMany).not.toHaveBeenCalled();
    });

    it('should show admins every business, pending and rejected included', async () => {
      prisma.admin.findUnique.mockResolvedValue(usersAdmin);
      prisma.seller.findMany.mockResolvedValue([mockSeller]);

      await service.getSellers({ language: Language.ES, adminId: 'admin-1' });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {} }),
      );
    });

    it('should let admins filter by approvalStatus', async () => {
      prisma.admin.findUnique.mockResolvedValue(usersAdmin);
      prisma.seller.findMany.mockResolvedValue([mockSeller]);

      await service.getSellers({
        language: Language.ES,
        adminId: 'admin-1',
        approvalStatus: BusinessApprovalStatus.PENDING,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            businessProfile: { approvalStatus: BusinessApprovalStatus.PENDING },
          },
        }),
      );
    });

    it('should apply page and pageSize', async () => {
      const sellers = [mockSeller];
      prisma.seller.findMany.mockResolvedValue(sellers);

      await service.getSellers({
        language: Language.ES,
        page: 2,
        pageSize: 5,
      });

      expect(prisma.seller.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 5,
          skip: 5,
        }),
      );
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.findMany.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getSellers({ language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorGetSellers);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.findMany.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getSellers({ language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorGetSellers);
    });
  });

  describe('getSellerById', () => {
    it('should return seller by id successfully', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);

      const result = await service.getSellerById({
        id: 'seller-123',
        language: Language.ES,
      });

      expect(result).toEqual(mockSeller);
      expect(prisma.seller.findUnique).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        include: expect.any(Object),
      });
    });

    it('should return the seller for a guest request without authentication', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);

      const result = await service.getSellerById({
        id: 'seller-123',
        language: Language.ES,
      });

      expect(result).toEqual(mockSeller);
    });

    it('should return null when the seller does not exist', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);

      const result = await service.getSellerById({
        id: 'unknown-seller',
        language: Language.ES,
      });

      expect(result).toBeNull();
    });

    describe('a business EKORU has not approved (USR-2)', () => {
      const pendingBusiness = {
        ...mockSeller,
        id: 'biz-1',
        sellerType: SellerType.COMPANY,
        businessProfile: {
          ...mockBusinessProfile,
          sellerId: 'biz-1',
          approvalStatus: BusinessApprovalStatus.PENDING,
        },
      };

      beforeEach(() => {
        prisma.seller.findUnique.mockResolvedValue(pendingBusiness);
      });

      it('reads as null for the public', async () => {
        await expect(
          service.getSellerById({ id: 'biz-1', language: Language.ES }),
        ).resolves.toBeNull();
      });

      it('reads as null for another seller', async () => {
        await expect(
          service.getSellerById({
            id: 'biz-1',
            language: Language.ES,
            sellerId: 'seller-123',
          }),
        ).resolves.toBeNull();
      });

      it('is visible to the business itself', async () => {
        const result = await service.getSellerById({
          id: 'biz-1',
          language: Language.ES,
          sellerId: 'biz-1',
        });
        expect(result?.id).toBe('biz-1');
      });

      it('is visible to a platform admin with MANAGE_USERS', async () => {
        prisma.admin.findUnique.mockResolvedValue({
          adminType: 'PLATFORM',
          role: 'SUPPORT',
          permissions: ['MANAGE_USERS'],
          isActive: true,
          sellerId: null,
        });
        const result = await service.getSellerById({
          id: 'biz-1',
          language: Language.ES,
          adminId: 'admin-1',
        });
        expect(result?.id).toBe('biz-1');
      });

      it("is visible to the business's own business admin only", async () => {
        const own = {
          adminType: 'BUSINESS',
          role: 'BUSINESS_OWNER',
          permissions: [],
          isActive: true,
          sellerId: 'biz-1',
        };
        prisma.admin.findUnique.mockResolvedValue(own);
        await expect(
          service.getSellerById({
            id: 'biz-1',
            language: Language.ES,
            adminId: 'admin-own',
          }),
        ).resolves.toMatchObject({ id: 'biz-1' });

        prisma.admin.findUnique.mockResolvedValue({
          ...own,
          sellerId: 'other',
        });
        await expect(
          service.getSellerById({
            id: 'biz-1',
            language: Language.ES,
            adminId: 'admin-other',
          }),
        ).resolves.toBeNull();
      });

      it('shows an approved business to everyone', async () => {
        prisma.seller.findUnique.mockResolvedValue({
          ...pendingBusiness,
          businessProfile: {
            ...pendingBusiness.businessProfile,
            approvalStatus: BusinessApprovalStatus.APPROVED,
          },
        });
        const result = await service.getSellerById({
          id: 'biz-1',
          language: Language.ES,
        });
        expect(result?.id).toBe('biz-1');
      });
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getSellerById({
          id: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorGetSellerById);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getSellerById({
          id: 'seller-123',
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorGetSellerById);
    });
  });

  describe('getSellerByIdForReference', () => {
    it('should return seller for reference', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);

      const result = await service.getSellerByIdForReference('seller-123');

      expect(result).toEqual(mockSeller);
    });

    it('should return null on error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));

      const result = await service.getSellerByIdForReference('seller-123');

      expect(result).toBeNull();
    });
  });

  describe('getMe', () => {
    it('should return mapped person profile with translated country name', async () => {
      const countryDate = new Date('2024-01-01');
      const sellerWithProfile = {
        ...mockSeller,
        personProfile: mockPersonProfile,
        country: {
          id: 1,
          createdAt: countryDate,
          updatedAt: countryDate,
          translation: [{ name: 'Chile' }],
        },
        region: null,
        city: null,
        county: null,
        sellerLevel: null,
        sellerPreferences: null,
      };
      prisma.seller.findUnique
        .mockResolvedValueOnce({ sellerType: SellerType.PERSON })
        .mockResolvedValueOnce(sellerWithProfile);

      const result = await service.getMe({
        sellerId: 'seller-123',
        language: Language.ES,
        adminId: 'admin-1',
      });

      expect(result).toMatchObject({
        country: {
          id: 1,
          country: 'Chile',
          createdAt: countryDate,
          updatedAt: countryDate,
        },
      });
      expect(prisma.seller.findUnique).toHaveBeenCalledTimes(2);
    });

    it('should pass language filter to country translation query', async () => {
      const sellerWithProfile = {
        ...mockSeller,
        personProfile: mockPersonProfile,
        country: null,
        region: null,
        city: null,
        county: null,
        sellerLevel: null,
        sellerPreferences: null,
      };
      prisma.seller.findUnique
        .mockResolvedValueOnce({ sellerType: SellerType.PERSON })
        .mockResolvedValueOnce(sellerWithProfile);

      await service.getMe({
        sellerId: 'seller-123',
        language: Language.EN,
        adminId: 'admin-1',
      });

      expect(prisma.seller.findUnique).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          include: expect.objectContaining({
            country: expect.objectContaining({
              select: expect.objectContaining({
                translation: {
                  where: { language: Language.EN },
                  select: { name: true },
                },
              }),
            }),
          }),
        }),
      );
    });

    it('should return business profile for STARTUP seller type', async () => {
      const sellerWithProfile = {
        ...mockSeller,
        sellerType: SellerType.STARTUP,
        businessProfile: mockBusinessProfile,
      };
      prisma.seller.findUnique
        .mockResolvedValueOnce({ sellerType: SellerType.STARTUP })
        .mockResolvedValueOnce(sellerWithProfile);

      const result = await service.getMe({
        sellerId: 'seller-123',
        language: Language.ES,
        adminId: 'admin-1',
      });

      expect(result).toEqual(sellerWithProfile);
    });

    it('should return business profile for COMPANY seller type', async () => {
      const sellerWithProfile = {
        ...mockSeller,
        sellerType: SellerType.COMPANY,
        businessProfile: mockBusinessProfile,
      };
      prisma.seller.findUnique
        .mockResolvedValueOnce({ sellerType: SellerType.COMPANY })
        .mockResolvedValueOnce(sellerWithProfile);

      const result = await service.getMe({
        sellerId: 'seller-123',
        language: Language.ES,
        adminId: 'admin-1',
      });

      expect(result).toEqual(sellerWithProfile);
    });

    it('should return null for unknown seller type', async () => {
      prisma.seller.findUnique.mockResolvedValue({ sellerType: null });

      const result = await service.getMe({
        sellerId: 'seller-123',
        language: Language.ES,
        adminId: 'admin-1',
      });

      expect(result).toBeNull();
    });

    it('should throw UnAuthorizedError with ES message when sellerId is not provided', async () => {
      await expect(
        service.getMe({
          sellerId: '',
          language: Language.ES,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
    });

    it('should throw UnAuthorizedError with EN message when sellerId is not provided', async () => {
      await expect(
        service.getMe({
          sellerId: '',
          language: Language.EN,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].unauthorized);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getMe({
          sellerId: 'seller-123',
          language: Language.ES,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorGetMe);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.getMe({
          sellerId: 'seller-123',
          language: Language.EN,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorGetMe);
    });
  });

  describe('getSellerLevels', () => {
    it('should return all seller levels', async () => {
      const levels = [mockSellerLevel];
      prisma.sellerLevel.findMany.mockResolvedValue(levels);

      const result = await service.getSellerLevels(Language.ES);

      expect(result).toEqual(levels);
      expect(prisma.sellerLevel.findMany).toHaveBeenCalledWith({
        orderBy: { levelName: 'asc' },
      });
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.sellerLevel.findMany.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(service.getSellerLevels(Language.ES)).rejects.toThrow(
        sellerMessages[Language.ES].errorGetSellerLevels,
      );
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.sellerLevel.findMany.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(service.getSellerLevels(Language.EN)).rejects.toThrow(
        sellerMessages[Language.EN].errorGetSellerLevels,
      );
    });
  });

  describe('getSellerLevel', () => {
    it('should return seller level by id', async () => {
      prisma.sellerLevel.findUnique.mockResolvedValue(mockSellerLevel);

      const result = await service.getSellerLevel({
        id: '1',
        language: Language.ES,
      });

      expect(result).toEqual(mockSellerLevel);
      expect(prisma.sellerLevel.findUnique).toHaveBeenCalledWith({
        where: { id: 1 },
      });
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.sellerLevel.findUnique.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.getSellerLevel({ id: '1', language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorGetSellerLevel);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.sellerLevel.findUnique.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.getSellerLevel({ id: '1', language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorGetSellerLevel);
    });
  });

  describe('registerPerson', () => {
    const input = {
      email: 'TEST@EXAMPLE.COM',
      password: 'password123',
      firstName: 'John',
      lastName: 'Doe',
      sellerType: SellerType.PERSON,
    };

    it('should register person successfully and send welcome email with language', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      prisma.$transaction.mockImplementation(async (callback) => {
        return await callback({
          seller: {
            create: jest.fn().mockResolvedValue(mockSeller),
          },
          personProfile: {
            create: jest.fn().mockResolvedValue(mockPersonProfile),
          },
        });
      });

      const result = await service.registerPerson({
        input,
        language: Language.ES,
      });

      // The welcome points come from the points engine (REGISTRATION rule).
      expect(result).toEqual({ ...mockSeller, points: 10 });
      expect(mockPointsService.award).toHaveBeenCalledWith({
        sellerId: mockSeller.id,
        kind: 'REGISTRATION',
        reference: 'registration',
      });
      expect(prisma.seller.findUnique).toHaveBeenCalledWith({
        where: { email: 'test@example.com' },
      });
      expect(bcrypt.genSalt).toHaveBeenCalledWith(12);
      expect(bcrypt.hash).toHaveBeenCalledWith('password123', 'salt');
      expect(mailService.sendWelcomeEmail).toHaveBeenCalledWith({
        email: 'test@example.com',
        name: 'John',
        businessName: '',
        locale: Language.ES.toLowerCase(),
      });
    });

    it('should pass the correct language to sendWelcomeEmail', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      prisma.$transaction.mockImplementation(async (callback) => {
        return await callback({
          seller: { create: jest.fn().mockResolvedValue(mockSeller) },
          personProfile: {
            create: jest.fn().mockResolvedValue(mockPersonProfile),
          },
        });
      });

      await service.registerPerson({ input, language: Language.EN });

      expect(mailService.sendWelcomeEmail).toHaveBeenCalledWith({
        email: 'test@example.com',
        name: 'John',
        businessName: '',
        locale: Language.EN.toLowerCase(),
      });
    });

    it('records the terms version ticked on the form (LEG-1)', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      prisma.termsVersion.findFirst.mockResolvedValue({
        id: 7,
        version: 2,
        summary: null,
      });
      const termsAcceptance = { create: jest.fn() };
      prisma.$transaction.mockImplementation(async (callback) => {
        return await callback({
          seller: { create: jest.fn().mockResolvedValue(mockSeller) },
          personProfile: {
            create: jest.fn().mockResolvedValue(mockPersonProfile),
          },
          termsAcceptance,
        });
      });

      await service.registerPerson({
        input: { ...input, acceptedTermsVersion: 2 },
        language: Language.ES,
      });

      expect(termsAcceptance.create).toHaveBeenCalledWith({
        data: { sellerId: mockSeller.id, termsVersionId: 7, source: 'SIGN_UP' },
      });
    });

    it('refuses a sign-up whose terms changed while the form was open', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      prisma.termsVersion.findFirst.mockResolvedValue({
        id: 7,
        version: 2,
        summary: null,
      });
      await expect(
        service.registerPerson({
          input: { ...input, acceptedTermsVersion: 1 },
          language: Language.ES,
        }),
      ).rejects.toThrow(legalMessages[Language.ES].termsChanged);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError with ES message when email already exists', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);
      await expect(
        service.registerPerson({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].emailAlreadyExists);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError with EN message when email already exists', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);
      await expect(
        service.registerPerson({ input, language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].emailAlreadyExists);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.registerPerson({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorRegisterPerson);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.registerPerson({ input, language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorRegisterPerson);
    });
  });

  describe('registerBusiness', () => {
    const applicationMessage =
      'We make reusable beeswax food wraps from organic cotton and local beeswax.';
    const input = {
      email: 'BUSINESS@EXAMPLE.COM',
      password: 'password123',
      businessName: 'Acme Corp',
      businessType: BusinessType.RETAIL,
      sellerType: SellerType.STARTUP,
      applicationMessage: `  ${applicationMessage}  `,
    };
    const businessSeller = {
      ...mockSeller,
      email: 'business@example.com',
      sellerType: SellerType.STARTUP,
    };

    const mockRegisterTx = () => {
      const tx = {
        seller: { create: jest.fn().mockResolvedValue(businessSeller) },
        businessProfile: {
          create: jest.fn().mockResolvedValue(mockBusinessProfile),
        },
      };
      prisma.$transaction.mockImplementation((callback) => callback(tx));
      return tx;
    };

    it('should store the application as PENDING and email the business and EKORU', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      const tx = mockRegisterTx();

      const result = await service.registerBusiness({
        input,
        language: Language.ES,
      });

      expect(result).toEqual({ ...businessSeller, points: 10 });
      expect(prisma.seller.findUnique).toHaveBeenCalledWith({
        where: { email: 'business@example.com' },
      });
      expect(tx.seller.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ contentLanguage: Language.ES }),
      });
      // The status is left to the column default (PENDING); the message is trimmed.
      expect(tx.businessProfile.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ applicationMessage }),
      });
      expect(
        mailService.sendBusinessApplicationReceivedEmail,
      ).toHaveBeenCalledWith({
        email: 'business@example.com',
        locale: Language.ES,
        data: { businessName: 'Acme Corp' },
      });
      expect(
        mailService.sendBusinessApplicationReviewEmail,
      ).toHaveBeenCalledWith({
        data: expect.objectContaining({
          sellerId: businessSeller.id,
          email: 'business@example.com',
          message: applicationMessage,
        }),
      });
      // The approval email is the welcome now.
      expect(mailService.sendWelcomeEmail).not.toHaveBeenCalled();
    });

    it('should email the business in the language it signed up in', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      mockRegisterTx();

      await service.registerBusiness({ input, language: Language.EN });

      expect(
        mailService.sendBusinessApplicationReceivedEmail,
      ).toHaveBeenCalledWith(expect.objectContaining({ locale: Language.EN }));
    });

    it('should reject a message that is only long because of whitespace', async () => {
      await expect(
        service.registerBusiness({
          input: { ...input, applicationMessage: `short${' '.repeat(60)}` },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].applicationMessageTooShort);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError with ES message when email already exists', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);
      await expect(
        service.registerBusiness({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].emailAlreadyExists);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw BadRequestError with EN message when email already exists', async () => {
      prisma.seller.findUnique.mockResolvedValue(mockSeller);
      await expect(
        service.registerBusiness({ input, language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].emailAlreadyExists);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.registerBusiness({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorRegisterBusiness);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.findUnique.mockRejectedValue(new Error('Database error'));
      await expect(
        service.registerBusiness({ input, language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorRegisterBusiness);
    });
  });

  describe('business review', () => {
    const platformAdmin = {
      adminType: 'PLATFORM',
      role: 'SUPER_ADMIN',
      permissions: [],
      isActive: true,
    };
    const reviewedSeller = {
      ...mockSeller,
      email: 'business@example.com',
      sellerType: SellerType.STARTUP,
      contentLanguage: Language.EN,
    };

    const mockReview = (approvalStatus: BusinessApprovalStatus | null) => {
      prisma.admin.findUnique.mockResolvedValue(platformAdmin);
      prisma.seller.findUnique.mockResolvedValue({
        businessProfile: approvalStatus
          ? { businessName: 'Acme Corp', approvalStatus }
          : null,
      });
      const tx = {
        businessProfile: { update: jest.fn() },
        adminActivityLog: { create: jest.fn() },
        seller: {
          findUniqueOrThrow: jest.fn().mockResolvedValue(reviewedSeller),
        },
      };
      prisma.$transaction.mockImplementation((callback) => callback(tx));
      return tx;
    };

    it('should approve a pending business and email it in its own language', async () => {
      const tx = mockReview(BusinessApprovalStatus.PENDING);

      await service.approveBusiness({
        adminId: 'admin-1',
        id: 'seller-123',
        language: Language.ES,
      });

      expect(tx.businessProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        data: expect.objectContaining({
          approvalStatus: BusinessApprovalStatus.APPROVED,
          reviewedById: 'admin-1',
          rejectionReason: null,
        }),
      });
      expect(tx.adminActivityLog.create).toHaveBeenCalled();
      expect(mailService.sendBusinessApprovedEmail).toHaveBeenCalledWith({
        email: 'business@example.com',
        locale: Language.EN,
        data: { businessName: 'Acme Corp' },
      });
    });

    it('should approve a previously rejected business', async () => {
      const tx = mockReview(BusinessApprovalStatus.REJECTED);

      await service.approveBusiness({
        adminId: 'admin-1',
        id: 'seller-123',
        language: Language.ES,
      });

      expect(tx.businessProfile.update).toHaveBeenCalled();
    });

    it('should refuse to approve an already approved business', async () => {
      mockReview(BusinessApprovalStatus.APPROVED);

      await expect(
        service.approveBusiness({
          adminId: 'admin-1',
          id: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].businessAlreadyApproved);
      expect(mailService.sendBusinessApprovedEmail).not.toHaveBeenCalled();
    });

    it('should refuse to review a seller that is not a business', async () => {
      mockReview(null);

      await expect(
        service.approveBusiness({
          adminId: 'admin-1',
          id: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].notABusiness);
    });

    it('should require an admin', async () => {
      await expect(
        service.approveBusiness({
          adminId: undefined as unknown as string,
          id: 'seller-123',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
    });

    it('should reject a pending business, store the reason and email it', async () => {
      const tx = mockReview(BusinessApprovalStatus.PENDING);

      await service.rejectBusiness({
        adminId: 'admin-1',
        id: 'seller-123',
        reason: '  We could not verify the materials you listed.  ',
        language: Language.ES,
      });

      expect(tx.businessProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        data: expect.objectContaining({
          approvalStatus: BusinessApprovalStatus.REJECTED,
          rejectionReason: 'We could not verify the materials you listed.',
        }),
      });
      expect(mailService.sendBusinessRejectedEmail).toHaveBeenCalledWith({
        email: 'business@example.com',
        locale: Language.EN,
        data: {
          businessName: 'Acme Corp',
          reason: 'We could not verify the materials you listed.',
        },
      });
    });

    it('should refuse a rejection without a real reason', async () => {
      mockReview(BusinessApprovalStatus.PENDING);

      await expect(
        service.rejectBusiness({
          adminId: 'admin-1',
          id: 'seller-123',
          reason: 'no',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].rejectionReasonTooShort);
    });

    it('should only reject pending applications', async () => {
      mockReview(BusinessApprovalStatus.APPROVED);

      await expect(
        service.rejectBusiness({
          adminId: 'admin-1',
          id: 'seller-123',
          reason: 'We could not verify the materials you listed.',
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].businessNotPending);
    });
  });

  describe('reapplyBusiness (USR-5)', () => {
    const message =
      'Ahora fabricamos todo con madera recuperada certificada y adjuntamos la lista de materiales por producto.';
    const rejected = {
      id: 'biz-1',
      email: 'biz@example.com',
      password: 'stored-hash',
      sellerType: SellerType.COMPANY,
      loginAttempts: 0,
      lockedUntil: null,
      businessProfile: {
        businessName: 'Acme',
        businessType: BusinessType.RETAIL,
        approvalStatus: BusinessApprovalStatus.REJECTED,
        rejectionReason: 'Faltan los materiales de cada producto.',
      },
    };
    const input = {
      email: 'Biz@Example.com ',
      password: 'secret123',
      applicationMessage: message,
    };

    beforeEach(() => {
      prisma.$transaction.mockResolvedValue([]);
    });

    it('moves a rejected business back to PENDING and emails both sides', async () => {
      prisma.seller.findUnique.mockResolvedValue(rejected);
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.reapplyBusiness({ input, language: Language.ES }),
      ).resolves.toBe(true);

      expect(prisma.seller.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { email: 'biz@example.com' } }),
      );
      expect(prisma.businessProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'biz-1' },
        data: {
          approvalStatus: BusinessApprovalStatus.PENDING,
          applicationMessage: message,
          rejectionReason: null,
          reviewedAt: null,
          reviewedById: null,
        },
      });
      expect(prisma.$transaction).toHaveBeenCalled();
      expect(
        mailService.sendBusinessApplicationReceivedEmail,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'biz@example.com' }),
      );
      expect(
        mailService.sendBusinessApplicationReviewEmail,
      ).toHaveBeenCalledWith({
        data: expect.objectContaining({
          sellerId: 'biz-1',
          message,
          previousRejectionReason: 'Faltan los materiales de cada producto.',
        }),
      });
    });

    it('answers an unknown email like a wrong password, after a dummy compare', async () => {
      prisma.seller.findUnique.mockResolvedValue(null);
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.reapplyBusiness({ input, language: Language.EN }),
      ).rejects.toThrow(sellerMessages[Language.EN].reapplyInvalidCredentials);
      expect(bcrypt.compare).toHaveBeenCalled();
      expect(prisma.businessProfile.update).not.toHaveBeenCalled();
    });

    it('counts a wrong password toward the login lock', async () => {
      prisma.seller.findUnique.mockResolvedValue({
        ...rejected,
        loginAttempts: 7,
      });
      (bcrypt.compare as jest.Mock).mockResolvedValue(false);

      await expect(
        service.reapplyBusiness({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].reapplyInvalidCredentials);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'biz-1' },
        data: { loginAttempts: 8, lockedUntil: expect.any(Date) },
      });
      expect(prisma.businessProfile.update).not.toHaveBeenCalled();
    });

    it('refuses a locked account without checking the password', async () => {
      prisma.seller.findUnique.mockResolvedValue({
        ...rejected,
        lockedUntil: new Date(Date.now() + 60_000),
      });

      await expect(
        service.reapplyBusiness({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].reapplyAccountLocked);
      expect(bcrypt.compare).not.toHaveBeenCalled();
    });

    it.each([BusinessApprovalStatus.PENDING, BusinessApprovalStatus.APPROVED])(
      'refuses a business that is %s',
      async (approvalStatus) => {
        prisma.seller.findUnique.mockResolvedValue({
          ...rejected,
          businessProfile: { ...rejected.businessProfile, approvalStatus },
        });
        (bcrypt.compare as jest.Mock).mockResolvedValue(true);

        await expect(
          service.reapplyBusiness({ input, language: Language.ES }),
        ).rejects.toThrow(sellerMessages[Language.ES].businessNotRejected);
        expect(prisma.businessProfile.update).not.toHaveBeenCalled();
      },
    );

    it('refuses a person account', async () => {
      prisma.seller.findUnique.mockResolvedValue({
        ...rejected,
        sellerType: SellerType.PERSON,
        businessProfile: null,
      });
      (bcrypt.compare as jest.Mock).mockResolvedValue(true);

      await expect(
        service.reapplyBusiness({ input, language: Language.ES }),
      ).rejects.toThrow(sellerMessages[Language.ES].businessNotRejected);
    });

    it('rejects a padded, too-short message before any lookup', async () => {
      await expect(
        service.reapplyBusiness({
          input: { ...input, applicationMessage: `  short  ${' '.repeat(60)}` },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].applicationMessageTooShort);
      expect(prisma.seller.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('updateSeller', () => {
    const input = {
      countryId: 1,
      regionId: 2,
      cityId: 3,
      countyId: 4,
    };

    it('should update seller successfully', async () => {
      const updatedSeller = { ...mockSeller, ...input };
      prisma.seller.update.mockResolvedValue(updatedSeller);

      const result = await service.updateSeller({
        sellerId: 'seller-123',
        adminId: 'admin-1',
        input,
        language: Language.ES,
      });

      expect(result).toEqual(updatedSeller);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: input,
        include: expect.any(Object),
      });
    });

    it('should throw UnAuthorizedError with ES message when sellerId is not provided', async () => {
      await expect(
        service.updateSeller({
          sellerId: '',
          adminId: '',
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
      expect(prisma.seller.update).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError with EN message when sellerId is not provided', async () => {
      await expect(
        service.updateSeller({
          sellerId: '',
          adminId: '',
          input,
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].unauthorized);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));
      await expect(
        service.updateSeller({
          sellerId: 'seller-123',
          adminId: '',
          input,
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorUpdateSeller);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));
      await expect(
        service.updateSeller({
          sellerId: 'seller-123',
          adminId: '',
          input,
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorUpdateSeller);
    });
  });

  describe('updatePersonProfile', () => {
    it('should update person profile successfully', async () => {
      const input = { firstName: 'Jane', lastName: 'Smith' };
      const updatedProfile = { ...mockPersonProfile, ...input };
      prisma.personProfile.update.mockResolvedValue(updatedProfile);

      const result = await service.updatePersonProfile({
        sellerId: 'seller-123',
        adminId: 'admin-1',
        input,
        language: Language.ES,
      });

      expect(result).toEqual(updatedProfile);
      expect(prisma.personProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        data: input,
      });
    });

    it('should process birthday date correctly', async () => {
      const input = { birthday: new Date('1990-01-01') };
      prisma.personProfile.update.mockResolvedValue(mockPersonProfile);

      await service.updatePersonProfile({
        sellerId: 'seller-123',
        adminId: 'admin-1',
        input,
        language: Language.ES,
      });

      expect(prisma.personProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        data: expect.objectContaining({
          birthday: expect.any(Date),
        }),
      });
    });

    it('should throw UnAuthorizedError with ES message when sellerId is not provided', async () => {
      await expect(
        service.updatePersonProfile({
          sellerId: '',
          adminId: '',
          input: { firstName: 'Jane' },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
      expect(prisma.personProfile.update).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError with EN message when sellerId is not provided', async () => {
      await expect(
        service.updatePersonProfile({
          sellerId: '',
          adminId: '',
          input: { firstName: 'Jane' },
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].unauthorized);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.personProfile.update.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updatePersonProfile({
          sellerId: 'seller-123',
          adminId: '',
          input: { firstName: 'Jane' },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorUpdatePersonProfile);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.personProfile.update.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updatePersonProfile({
          sellerId: 'seller-123',
          adminId: '',
          input: { firstName: 'Jane' },
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorUpdatePersonProfile);
    });
  });

  describe('updateBusinessProfile', () => {
    it('should update business profile successfully', async () => {
      const input = { businessName: 'New Corp' };
      const updatedProfile = { ...mockBusinessProfile, ...input };
      prisma.businessProfile.update.mockResolvedValue(updatedProfile);

      const result = await service.updateBusinessProfile({
        sellerId: 'seller-123',
        adminId: 'admin-1',
        input,
        language: Language.ES,
      });

      expect(result).toEqual(updatedProfile);
      expect(prisma.businessProfile.update).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        data: input,
      });
    });

    it('should throw UnAuthorizedError with ES message when sellerId is not provided', async () => {
      await expect(
        service.updateBusinessProfile({
          sellerId: '',
          adminId: '',
          input: { businessName: 'New Corp' },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
      expect(prisma.businessProfile.update).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError with EN message when sellerId is not provided', async () => {
      await expect(
        service.updateBusinessProfile({
          sellerId: '',
          adminId: '',
          input: { businessName: 'New Corp' },
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].unauthorized);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.businessProfile.update.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updateBusinessProfile({
          sellerId: 'seller-123',
          adminId: '',
          input: { businessName: 'New' },
          language: Language.ES,
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorUpdateBusinessProfile);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.businessProfile.update.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updateBusinessProfile({
          sellerId: 'seller-123',
          adminId: '',
          input: { businessName: 'New' },
          language: Language.EN,
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorUpdateBusinessProfile);
    });
  });

  describe('updateSellerPreferences', () => {
    it('should upsert seller preferences successfully', async () => {
      const input = {
        enableEmailNotifications: true,
        enablePushNotifications: false,
      };
      const preferences = { id: 1, sellerId: 'seller-123', ...input };
      prisma.sellerPreferences.upsert.mockResolvedValue(preferences);

      const result = await service.updateSellerPreferences({
        sellerId: 'seller-123',
        input,
        language: Language.ES,
        adminId: 'admin-1',
      });

      expect(result).toEqual(preferences);
      expect(prisma.sellerPreferences.upsert).toHaveBeenCalledWith({
        where: { sellerId: 'seller-123' },
        update: input,
        create: {
          sellerId: 'seller-123',
          ...input,
        },
      });
    });

    it('forgets the trusted phones in the same transaction when two-step verification is turned off (WEB-20)', async () => {
      const preferences = { id: 1, sellerId: 'seller-123' };
      prisma.sellerPreferences.upsert.mockReturnValue('upsert-op');
      prisma.$executeRaw = jest.fn().mockReturnValue('forget-op');
      prisma.$transaction.mockResolvedValue([preferences, 2]);

      const result = await service.updateSellerPreferences({
        sellerId: 'seller-123',
        input: { enableTwoFactorAuth: false },
        language: Language.ES,
        adminId: '',
      });

      expect(result).toEqual(preferences);
      expect(prisma.$transaction).toHaveBeenCalledWith([
        'upsert-op',
        'forget-op',
      ]);
      const [sql, sellerId] = prisma.$executeRaw.mock.calls[0] as [
        string[],
        string,
      ];
      expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
        'DELETE FROM "TrustedDevice" WHERE "sellerId" = ?',
      );
      expect(sellerId).toBe('seller-123');
    });

    it('keeps the trusted phones when two-step verification is turned on or left alone', async () => {
      prisma.$executeRaw = jest.fn();
      prisma.sellerPreferences.upsert.mockResolvedValue({ id: 1 });
      for (const input of [
        { enableTwoFactorAuth: true },
        { showMySocials: true },
      ]) {
        await service.updateSellerPreferences({
          sellerId: 'seller-123',
          input,
          language: Language.ES,
          adminId: '',
        });
      }
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError with ES message when sellerId is not provided', async () => {
      await expect(
        service.updateSellerPreferences({
          sellerId: '',
          input: {},
          language: Language.ES,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].unauthorized);
      expect(prisma.sellerPreferences.upsert).not.toHaveBeenCalled();
    });

    it('should throw UnAuthorizedError with EN message when sellerId is not provided', async () => {
      await expect(
        service.updateSellerPreferences({
          sellerId: '',
          input: {},
          language: Language.EN,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].unauthorized);
    });

    it('should throw InternalServerError with ES message on database error', async () => {
      prisma.sellerPreferences.upsert.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updateSellerPreferences({
          sellerId: 'seller-123',
          input: {},
          language: Language.ES,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.ES].errorUpdatePreferences);
    });

    it('should throw InternalServerError with EN message on database error', async () => {
      prisma.sellerPreferences.upsert.mockRejectedValue(
        new Error('Database error'),
      );
      await expect(
        service.updateSellerPreferences({
          sellerId: 'seller-123',
          input: {},
          language: Language.EN,
          adminId: '',
        }),
      ).rejects.toThrow(sellerMessages[Language.EN].errorUpdatePreferences);
    });
  });

  describe('resolveProfile', () => {
    it('should resolve person profile', () => {
      const seller = {
        ...mockSeller,
        personProfile: mockPersonProfile,
      } as any;

      const result = service.resolveProfile(seller);

      expect(result).toEqual({
        ...mockPersonProfile,
        __typename: 'PersonProfile',
      });
    });

    it('should resolve business profile for STARTUP', () => {
      const seller = {
        ...mockSeller,
        sellerType: SellerType.STARTUP,
        businessProfile: mockBusinessProfile,
      } as any;

      const result = service.resolveProfile(seller);

      expect(result).toEqual({
        ...mockBusinessProfile,
        __typename: 'BusinessProfile',
      });
    });

    it('should resolve business profile for COMPANY', () => {
      const seller = {
        ...mockSeller,
        sellerType: SellerType.COMPANY,
        businessProfile: mockBusinessProfile,
      } as any;

      const result = service.resolveProfile(seller);

      expect(result).toEqual({
        ...mockBusinessProfile,
        __typename: 'BusinessProfile',
      });
    });

    it('should return null when no profile is available', () => {
      const seller = {
        ...mockSeller,
        personProfile: null,
        businessProfile: null,
      } as any;

      const result = service.resolveProfile(seller);

      expect(result).toBeNull();
    });
  });

  describe('awardPoints', () => {
    it('should increment the seller points and return the new total', async () => {
      prisma.seller.update.mockResolvedValue({ points: 30 });

      const result = await service.awardPoints('seller-123', 10);

      expect(result).toBe(30);
      expect(prisma.seller.update).toHaveBeenCalledWith({
        where: { id: 'seller-123' },
        data: { points: { increment: 10 } },
        select: { points: true },
      });
    });

    it('should propagate database errors', async () => {
      prisma.seller.update.mockRejectedValue(new Error('Database error'));

      await expect(service.awardPoints('seller-123', 10)).rejects.toThrow(
        'Database error',
      );
    });
  });

  // The gate for deleting an account and for a ban.
  describe('getPendingObligations', () => {
    const run = async (row: Record<string, number>) => {
      const queryRaw = jest.fn().mockResolvedValue([row]);
      const result = await service.getPendingObligations({
        client: { $queryRaw: queryRaw } as any,
        sellerId: 'seller-123',
      });
      const sql = (queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
      return { result, sql };
    };

    it('adds up every open kind', async () => {
      const { result } = await run({
        orders: 1,
        payments: 0,
        refunds: 0,
        quotations: 2,
        bookings: 1,
        deals: 1,
      });
      expect(result.total).toBe(5);
      expect(result.obligations.quotations).toBe(2);
    });

    it('counts the deals under way between people, on either side', async () => {
      const { sql } = await run({ deals: 0 });
      const deals = sql.slice(
        sql.indexOf('FROM "P2PDeal"'),
        sql.indexOf('AS "deals"'),
      );
      expect(deals).toContain('"buyerId" = ? OR "sellerId" = ?');
      expect(deals).toContain("status IN ('ACCEPTED', 'DISPUTED')");
      // The old exchanges table: nothing writes it since P2PDeal.
      expect(sql).not.toContain('"Exchange"');
    });

    it('counts a booking by its state alone, not the unused paymentStatus column', async () => {
      // Bookings are paid on site and nothing writes paymentStatus, which
      // stays PENDING: reading it kept every past booking open for ever, so
      // its client and provider could never delete their accounts.
      const { sql } = await run({ bookings: 0 });
      const bookings = sql.slice(
        sql.indexOf('FROM "ServiceBooking"'),
        sql.indexOf('AS "bookings"'),
      );
      expect(bookings).toContain(
        "status IN ('PENDING', 'CONFIRMED', 'IN_PROGRESS')",
      );
      expect(bookings).not.toContain('paymentStatus');
    });
  });
});
