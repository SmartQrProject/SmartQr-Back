import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';

import { CreateRestaurantsDto } from './dto/create-restaurants.dto';
import { CreateRestaurantsExistingDto } from './dto/create-restaurants-existing.dto';
import { User } from 'src/shared/entities/user.entity';
import { DataSource, Repository } from 'typeorm';
import { Restaurant } from 'src/shared/entities/restaurant.entity';
import { InjectRepository } from '@nestjs/typeorm';
import { BcryptService } from 'src/common/services/bcrypt.service';
import { MailService } from 'src/common/services/mail.service';
import { StripeService } from '../stripe/stripe.service';
import { OnEvent } from '@nestjs/event-emitter';
import { RestaurantTable } from 'src/shared/entities/restaurant-table.entity';

@Injectable()
export class RestaurantsService {
  constructor(
    @InjectRepository(Restaurant)
    private readonly restaurantRepository: Repository<Restaurant>,
    private readonly bcryptService: BcryptService,
    private dataSource: DataSource,
    private mailService: MailService,
    @Inject() private readonly stripeService: StripeService,
  ) {}

  async createRestaurants(dto: CreateRestaurantsDto) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const sanitizedSlug = dto.slug.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();

      // Validar slug único
      const slugExists = await queryRunner.manager.findOneBy(Restaurant, {
        slug: sanitizedSlug,
      });
      if (slugExists) {
        throw new BadRequestException('Restaurant already Registered');
      }

      // Revisar si ya existe un usuario con ese email
      const emailExists = await queryRunner.manager.findOne(User, {
        where: { email: dto.owner_email },
        relations: { restaurants: true },
      });

      let ownerUser: User | null = null;
      if (emailExists) {
        ownerUser = emailExists;
      }

      const newRestaurants = await queryRunner.manager.save(
        queryRunner.manager.create(Restaurant, {
          name: dto.name,
          slug: sanitizedSlug,
          owner_email: dto.owner_email,
          wasTrial: dto.isTrial,
        }),
      );

      const counterTable = await queryRunner.manager.save(
        queryRunner.manager.create(RestaurantTable, {
          code: 'counter',

          restaurant: newRestaurants,
        }),
      );

      let newUser: User;
      if (ownerUser) {
        ownerUser.restaurants = [...ownerUser.restaurants, newRestaurants];
        newUser = await queryRunner.manager.save(ownerUser);
      } else {
        if (!dto.owner_name || !dto.owner_pass) {
          throw new BadRequestException(
            'owner_name and owner_pass are required for new users',
          );
        }
        newUser = await queryRunner.manager.save(
          queryRunner.manager.create(User, {
            email: dto.owner_email,
            password: await this.bcryptService.hash(dto.owner_pass),
            role: 'owner',
            name: dto.owner_name,
            restaurants: [newRestaurants],
          }),
        );
      }
      const stripe = await this.stripeService.createSubscriptionSession(newRestaurants.slug, dto.isTrial);
      await queryRunner.commitTransaction();

      //nodemailer
      try {
        await this.sendEmail4Creation(newRestaurants, newUser, ownerUser ? 'assigned' : 'created');
      } catch (error) {
        console.error('Failed to send email notification:', error);
        // Continue execution even if email fails
      }

      return { url: stripe.url };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async createRestaurantExistingOwner(
    dto: CreateRestaurantsExistingDto,
  ) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const sanitizedSlug = dto.slug.replace(/[^a-zA-Z0-9-]/g, '').toLowerCase();

      const slugExists = await queryRunner.manager.findOneBy(Restaurant, {
        slug: sanitizedSlug,
      });
      if (slugExists) {
        throw new BadRequestException('Restaurant already Registered');
      }

      const ownerUser = await queryRunner.manager.findOne(User, {
        where: { email: dto.owner_email },
        relations: { restaurants: true },
      });
      if (!ownerUser) {
        throw new BadRequestException('Owner email not registered');
      }

      const newRestaurant = await queryRunner.manager.save(
        queryRunner.manager.create(Restaurant, {
          name: dto.name,
          slug: sanitizedSlug,
          owner_email: dto.owner_email,
          wasTrial: dto.isTrial,
        }),
      );

      await queryRunner.manager.save(
        queryRunner.manager.create(RestaurantTable, {
          code: 'counter',
          restaurant: newRestaurant,
        }),
      );

      ownerUser.restaurants = [...ownerUser.restaurants, newRestaurant];
      const updatedUser = await queryRunner.manager.save(ownerUser);

      const stripe = await this.stripeService.createSubscriptionSession(
        newRestaurant.slug,
        dto.isTrial,
      );
      await queryRunner.commitTransaction();

      try {
        await this.sendEmail4Creation(newRestaurant, updatedUser, 'assigned');
      } catch (error) {
        console.error('Failed to send email notification:', error);
      }

      return { url: stripe.url };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async getRestaurants(slug: string) {
    const restaurantsBySlug: Restaurant | null = await this.restaurantRepository.findOne({
      where: {
        slug,
        exist: true,
        is_active: true,
      },
      relations: {
        categories: {
          products: true,
        },
      },
    });
    if (!restaurantsBySlug) throw new NotFoundException(`Restaurant with slug ${slug} not found`);
    return restaurantsBySlug;
  }
  async getRestaurantsPublic(slug: string) {
    const restaurant = await this.restaurantRepository.findOne({
      where: {
        slug,
        exist: true,
        is_active: true,
      },
      relations: {
        categories: {
          products: true,
        },
      },
    });

    if (!restaurant) {
      throw new NotFoundException(`Restaurant with slug ${slug} not found`);
    }

    const result = {
      name: restaurant.name,
      slug: restaurant.slug,
      is_active: restaurant.is_active,
      banner: restaurant.banner,
      address: restaurant.address,
      phone: restaurant.phone,
      description: restaurant.description,
      tags: restaurant.tags,
      trading_hours: restaurant.trading_hours,
      ordering_times: restaurant.ordering_times,
      latitude: restaurant.latitude,
      longitude: restaurant.longitude,
      categories: restaurant.categories
        .filter((c) => c.exist)
        .map((category) => ({
          name: category.name,
          sequenceNumber: category.sequenceNumber,
          products: category.products
            .filter((p) => p.exist)
            .map((product) => ({
              sequenceNumber: product.sequenceNumber,
              id: product.id,
              name: product.name,
              description: product.description,
              price: product.price,
              image_url: product.image_url,
              is_available: product.is_available,
              details: product.details,
            })),
        })),
    };

    return result;
  }

  async patchRestaurantBySlug(slug, restaurantData, req): Promise<string> {
    // Validar slug único
    const slugExists = await this.restaurantRepository.findOneBy({ slug });

    if (!slugExists || !slugExists.exist) {
      throw new BadRequestException(`Restaurant NOT Registered with this slug ${slug}`);
    }

    if (!req.user.roles.includes('superAdmin')) {
      if (!req.user.roles.includes('owner')) {
        throw new NotFoundException(`You can not update data for this restaurant ${slug}.`);
      } else if (req.user.email !== slugExists.owner_email) {
        throw new NotFoundException(`You can not update data for this restaurant ${slug}.`);
      }
    }

    const mergedRest = this.restaurantRepository.merge(slugExists, restaurantData);
    await this.restaurantRepository.save(mergedRest);

    try {
      await this.sendEmail(slugExists, 'updated'); //nodemailer
    } catch (error) {
      console.error('Failed to send email notification:', error);
      // Continue execution even if email fails
    }

    return `Restaurante ${slug} data were updated.`;
  }

  @OnEvent('restaurant.paid')
  async activatePlan(slug: string) {
    const result = await this.restaurantRepository.update({ slug }, { is_active: true });

    if (result.affected === 0) {
      throw new NotFoundException(`Restaurant with slug ${slug} not found`);
    }
  }

  async deactivatePlan(slug: string) {
    const result = await this.restaurantRepository.update({ slug }, { is_active: false });

    if (result.affected === 0) {
      throw new NotFoundException(`Restaurant with slug ${slug} not found`);
    }
  }

  getAllRestaurants() {
    return this.restaurantRepository.find({
      where: { exist: true },
    });
  }

  async deleteRestaurantBySlug(slug, req): Promise<string> {
    const slugExists = await this.restaurantRepository.findOneBy({ slug });

    if (!slugExists || !slugExists.exist) {
      throw new BadRequestException(`Restaurant NOT Registered with this slug ${slug}`);
    }

    if (!req.user.roles.includes('superAdmin')) {
      if (!req.user.roles.includes('owner')) {
        throw new NotFoundException(`You can not update data for this restaurant ${slug}.`);
      } else if (req.user.email !== slugExists.owner_email) {
        throw new NotFoundException(`You can not update data for this restaurant ${slug}.`);
      }
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await queryRunner.manager.createQueryBuilder().update(Restaurant).set({ is_active: false, exist: false }).where('id = :id ', { id: slugExists.id }).execute();
      await queryRunner.manager.createQueryBuilder().update(User).set({ is_active: false, exist: false }).where('restaurantId = :id', { id: slugExists.id }).execute();

      try {
        await this.sendEmail(slugExists, 'deleted'); //nodemailer
      } catch (error) {
        console.error('Failed to send email notification:', error);
        // Continue execution even if email fails
      }

      await queryRunner.commitTransaction();
      console.log('Restaurante y usuarios desactivados correctamente');
    } catch (err) {
      await queryRunner.rollbackTransaction();
      console.error('Error al desactivar restaurante y usuarios:', err);
      throw err;
    } finally {
      await queryRunner.release();
    }

    return `Restaurante ${slug} data was deleted.`;
  }

  async sendEmail(rest: Restaurant, accion) {
    const subject = `The restaurant ${rest.name} was ${accion} successfully. `;
    const textmsg = `Hello ${rest.owner_email},  Your restaurant account have been ${accion}.
      
      Restaurant Name: ${rest.name}  
      Slug: ${rest.slug}  
      Owner:  ${rest.owner_email} `;
    const htmlTemplate = 'basico';
    await this.mailService.sendMail(rest.owner_email, subject, textmsg, htmlTemplate);
  }

  async sendEmail4Creation(newRestaurants: Restaurant, newUser, accion) {
    const isNewUser = accion === 'created';
    const subject = isNewUser ? `Restaurant and Owner User were successfully created ${newRestaurants.name}` : `Restaurant ${newRestaurants.name} assigned successfully`;
    const textmsg = isNewUser
      ? `Hello ${newUser.name},  Your Restaurant has been created and your profile has been created.

User: ${newUser.email} `
      : `Hello ${newUser.name},  A new restaurant has been added to your account.

Restaurant: ${newRestaurants.name}`;
    const htmlTemplate = 'basico';
    await this.mailService.sendMail(newUser.email, subject, textmsg, htmlTemplate);
  }
}
